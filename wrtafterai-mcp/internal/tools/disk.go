// disk.go：硬盘枚举、SMART 健康与受控挂载/卸载。
package tools

import (
	"context"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var blockDevRE = regexp.MustCompile(`^(sd[a-z][0-9]*|nvme[0-9]+n[0-9]+p?[0-9]*|mmcblk[0-9]+p?[0-9]*|vd[a-z][0-9]*)$`)

type diskListInput struct{}

type diskListOutput struct {
	Devices []map[string]string `json:"devices"`
	Note    string              `json:"note,omitempty"`
}

func diskListHandler(ctx context.Context, req *mcp.CallToolRequest, in diskListInput) (*mcp.CallToolResult, diskListOutput, error) {
	out := diskListOutput{Devices: []map[string]string{}}
	// 必须用 -r -p -n：OpenWrt 的 lsblk 默认输出带 ├─/└─ 树形前缀，
	// 直接拼 /dev/<name> 会得到 /dev/└─sda1 这类非法路径；-p 输出完整设备路径。
	raw, err := backend.Run(ctx, 8*time.Second, "lsblk", "-nrpo", "NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT")
	if err == nil {
		out.Devices = parseLsblkRaw(raw)
		return nil, out, nil
	}

	// lsblk 不可用时读 /proc/partitions，至少给出设备名与块数（KB）。
	b, perr := os.ReadFile("/proc/partitions")
	if perr != nil {
		return nil, out, &simpleError{"无法读取块设备: " + briefErr(err)}
	}
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) != 4 || !blockDevRE.MatchString(f[3]) {
			continue
		}
		out.Devices = append(out.Devices, map[string]string{"name": f[3], "size_kb": f[2]})
	}
	out.Note = "lsblk 不可用，已从 /proc/partitions 降级读取，文件系统与挂载点未知"
	return nil, out, nil
}

// parseLsblkRaw 解析 `lsblk -nrpo NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT` 的无表头原始输出。
// NAME 为 /dev/... 完整路径，去掉前缀后与既有 name 字段语义一致；按列位置取值，
// 尾部 MOUNTPOINT 为空时字段数会不足 5，不应按 strings.Fields 的整体长度做列偏移。
func parseLsblkRaw(raw string) []map[string]string {
	devices := []map[string]string{}
	for _, line := range strings.Split(raw, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		name := strings.TrimPrefix(f[0], "/dev/")
		if name == "" || strings.ContainsAny(name, "├│└─") {
			continue
		}
		item := map[string]string{"name": name, "size": f[1], "type": f[2]}
		if len(f) > 3 {
			item["fstype"] = f[3]
		}
		if len(f) > 4 {
			item["mountpoint"] = f[4]
		}
		devices = append(devices, item)
	}
	return devices
}

type diskSmartInput struct {
	Device string `json:"device"`
}

type diskSmartOutput struct {
	Device string `json:"device"`
	Health string `json:"health,omitempty"`
	Raw    string `json:"raw,omitempty"`
	Note   string `json:"note,omitempty"`
}

func diskSmartHandler(ctx context.Context, req *mcp.CallToolRequest, in diskSmartInput) (*mcp.CallToolResult, diskSmartOutput, error) {
	out := diskSmartOutput{Device: in.Device}
	if !blockDevRE.MatchString(in.Device) {
		return nil, out, &simpleError{"device 格式不合法，例如 sda / sda1 / nvme0n1"}
	}
	if _, err := os.Stat("/dev/" + in.Device); err != nil {
		return nil, out, &simpleError{"设备不存在: /dev/" + in.Device}
	}
	raw, err := backend.Run(ctx, 15*time.Second, "smartctl", "-H", "-i", "/dev/"+in.Device)
	if err != nil {
		out.Note = "smartctl 执行失败: " + briefErr(err)
		return nil, out, nil
	}
	out.Raw = strings.TrimSpace(raw)
	if len(out.Raw) > 4000 {
		out.Raw = out.Raw[:4000] + "\n...[truncated]"
	}
	for _, line := range strings.Split(out.Raw, "\n") {
		if strings.Contains(line, "PASSED") || strings.Contains(line, "OK") {
			out.Health = "PASS"
			break
		}
		if strings.Contains(strings.ToUpper(line), "FAILED") {
			out.Health = "FAIL"
			break
		}
	}
	return nil, out, nil
}

type diskMountPayload struct {
	Device     string `json:"device"`
	MountPoint string `json:"mount_point"`
}

type diskMountInput struct {
	ConfirmInput
	Device string `json:"device"`
}

type diskMountOutput struct {
	Device     string         `json:"device"`
	MountPoint string         `json:"mount_point,omitempty"`
	Preview    *PreviewResult `json:"preview,omitempty"`
	Message    string         `json:"message,omitempty"`
}

func diskMountHandler(ctx context.Context, req *mcp.CallToolRequest, in diskMountInput) (*mcp.CallToolResult, diskMountOutput, error) {
	if !blockDevRE.MatchString(in.Device) {
		return nil, diskMountOutput{}, &simpleError{"device 格式不合法"}
	}
	mp := "/mnt/" + in.Device
	payload := diskMountPayload{Device: in.Device, MountPoint: mp}
	p, execute, preview, err := resolveConfirm(ctx, "router.disk_mount", in.ConfirmInput, payload,
		fmt.Sprintf("挂载 /dev/%s 到 %s（不会格式化）", in.Device, mp))
	if err != nil {
		return nil, diskMountOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, diskMountOutput{Device: p.Device, MountPoint: p.MountPoint, Preview: &preview}, nil
	}
	if err := os.MkdirAll(p.MountPoint, 0o755); err != nil {
		return nil, diskMountOutput{}, &simpleError{"创建挂载点失败: " + briefErr(err)}
	}
	if _, err := backend.Run(ctx, 15*time.Second, "mount", "/dev/"+p.Device, p.MountPoint); err != nil {
		return nil, diskMountOutput{}, &simpleError{"挂载失败: " + briefErr(err)}
	}
	return nil, diskMountOutput{Device: p.Device, MountPoint: p.MountPoint, Message: "mounted"}, nil
}

type diskUnmountInput struct {
	ConfirmInput
	Device string `json:"device"`
}

func diskUnmountHandler(ctx context.Context, req *mcp.CallToolRequest, in diskUnmountInput) (*mcp.CallToolResult, diskMountOutput, error) {
	if !blockDevRE.MatchString(in.Device) {
		return nil, diskMountOutput{}, &simpleError{"device 格式不合法"}
	}
	mp := "/mnt/" + in.Device
	payload := diskMountPayload{Device: in.Device, MountPoint: mp}
	p, execute, preview, err := resolveConfirm(ctx, "router.disk_unmount", in.ConfirmInput, payload,
		fmt.Sprintf("从 %s 卸载 /dev/%s", mp, in.Device))
	if err != nil {
		return nil, diskMountOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, diskMountOutput{Device: p.Device, MountPoint: p.MountPoint, Preview: &preview}, nil
	}
	if _, err := backend.Run(ctx, 15*time.Second, "umount", p.MountPoint); err != nil {
		return nil, diskMountOutput{}, &simpleError{"卸载失败: " + briefErr(err)}
	}
	return nil, diskMountOutput{Device: p.Device, MountPoint: p.MountPoint, Message: "unmounted"}, nil
}

// RegisterDisk 注册硬盘相关工具。
func RegisterDisk(s *mcp.Server, g *Guard) {
	AddGuardedTool(g, s, Spec{Name: "router.disk_list", Level: policy.LevelReadonly, Risk: RiskSafe}, &mcp.Tool{
		Name:        "router.disk_list",
		Description: "List block devices, partitions, filesystems and mount points (lsblk, falls back to /proc/partitions).",
	}, diskListHandler)

	AddGuardedTool(g, s, Spec{Name: "router.disk_smart", Level: policy.LevelReadonly, Risk: RiskSafe}, &mcp.Tool{
		Name:        "router.disk_smart",
		Description: "Read SMART health and identification for a block device. Requires smartmontools.",
	}, diskSmartHandler)

	AddGuardedTool(g, s, Spec{Name: "router.disk_mount", Level: policy.LevelWrite, Risk: RiskModerate}, &mcp.Tool{
		Name:        "router.disk_mount",
		Description: "Mount a block device under /mnt/<device>. Dry-run first; requires write token and confirm=true.",
	}, diskMountHandler)

	AddGuardedTool(g, s, Spec{Name: "router.disk_unmount", Level: policy.LevelWrite, Risk: RiskModerate}, &mcp.Tool{
		Name:        "router.disk_unmount",
		Description: "Unmount a device previously mounted under /mnt/<device>. Dry-run first; requires write token and confirm=true.",
	}, diskUnmountHandler)
}
