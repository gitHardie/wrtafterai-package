// write.go：常用路由器管理写工具（受控写：白名单 + dry-run + 二次确认 + 备份 + 审计）。
package tools

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// ---- 公共输出与校验 ----

type writeOutput struct {
	Preview *PreviewResult `json:"preview,omitempty"`
	Changes []string       `json:"changes,omitempty"`
	Message string         `json:"message,omitempty"`
}

var (
	serviceNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	hostnameRE    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,62}$`)
	macRE         = regexp.MustCompile(`^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$`)
	sectionRE     = regexp.MustCompile(`^[A-Za-z0-9_@\[\]-]+$`)
)

// 与固件 /etc/init.d/ 中实际存在的服务名对齐（tailscale 而非 tailscaled）。
var serviceWhitelist = map[string]bool{
	"dnsmasq": true, "network": true, "firewall": true, "wifi": true,
	"tailscale": true, "dockerd": true, "nlbwmon": true, "dropbear": true,
	"uhttpd": true, "sysntpd": true, "rsyslog": true,
}

var serviceActions = map[string]bool{
	"start": true, "stop": true, "restart": true, "enable": true, "disable": true,
}

var configWhitelist = map[string]map[string]bool{
	"system":    {"hostname": true, "timezone": true, "zonename": true, "description": true, "notes": true},
	"network":   {"ipaddr": true, "netmask": true, "gateway": true, "dns": true, "proto": true},
	"wireless":  {"ssid": true, "channel": true, "disabled": true, "txpower": true, "band": true, "htmode": true, "encryption": true},
	"dhcp":      {"leasetime": true, "start": true, "limit": true},
	"dropbear":  {"Interface": true, "Port": true},
	"tailscale": {"accept_dns": true, "fw_mode": true},
}

func uciRun(ctx context.Context, args ...string) (string, error) {
	return backend.Run(ctx, 10*time.Second, "uci", args...)
}

func uciSet(ctx context.Context, option, value string) error {
	_, err := uciRun(ctx, "set", option+"="+value)
	return err
}

func uciCommit(ctx context.Context, pkg string) error {
	_, err := uciRun(ctx, "commit", pkg)
	return err
}

func uciSections(ctx context.Context, pkg, typ string) ([]string, error) {
	out, err := uciRun(ctx, "-q", "show", pkg)
	if err != nil {
		return nil, err
	}
	prefix := pkg + "."
	sections := []string{}
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok || !strings.HasPrefix(k, prefix) || strings.Contains(k[len(prefix):], ".") {
			continue
		}
		if strings.Trim(v, "'\"") == typ {
			sections = append(sections, strings.TrimPrefix(k, prefix))
		}
	}
	return sections, nil
}

func uciListValues(ctx context.Context, option string) []string {
	out, err := uciRun(ctx, "-q", "get", option)
	if err != nil {
		return nil
	}
	vals := []string{}
	for _, line := range strings.Split(out, "\n") {
		if v := strings.Trim(strings.TrimSpace(line), "'\""); v != "" {
			vals = append(vals, v)
		}
	}
	return vals
}

func backupConfig(pkg string) error {
	src := filepath.Join("/etc/config", pkg)
	b, err := os.ReadFile(src)
	if err != nil {
		return nil // 配置不存在时无需备份
	}
	dir := filepath.Join("/etc/wrtafterai/backup", time.Now().Format("20060102-150405"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, pkg), b, 0o600)
}

func reloadService(ctx context.Context, name string) error {
	path := "/etc/init.d/" + name
	if _, err := os.Stat(path); err != nil {
		return nil
	}
	_, err := backend.Run(ctx, 15*time.Second, path, "restart")
	return err
}

func reloadByPackage(ctx context.Context, pkg string) error {
	switch pkg {
	case "network", "wireless":
		return reloadService(ctx, "network")
	case "dhcp":
		return reloadService(ctx, "dnsmasq")
	case "firewall":
		return reloadService(ctx, "firewall")
	case "dropbear":
		return reloadService(ctx, "dropbear")
	default:
		return nil
	}
}

// ---- router.service_control / router.restart_network ----

type serviceControlInput struct {
	ConfirmInput
	Service string `json:"service"`
	Action  string `json:"action"`
}

type servicePayload struct {
	Service string `json:"service"`
	Action  string `json:"action"`
}

func serviceControlHandler(ctx context.Context, req *mcp.CallToolRequest, in serviceControlInput) (*mcp.CallToolResult, writeOutput, error) {
	svc, action := strings.ToLower(in.Service), strings.ToLower(in.Action)
	if !serviceWhitelist[svc] {
		return nil, writeOutput{}, &simpleError{"服务不在白名单: " + in.Service}
	}
	if !serviceActions[action] {
		return nil, writeOutput{}, &simpleError{"action 只能是 start/stop/restart/enable/disable"}
	}
	payload := servicePayload{Service: svc, Action: action}
	p, execute, preview, err := resolveConfirm(ctx, "router.service_control", in.ConfirmInput, payload,
		fmt.Sprintf("对服务 %s 执行 %s", svc, action))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if p.Service == "wifi" {
		cmd := map[string]string{"restart": "reload", "start": "up", "stop": "down"}[p.Action]
		if cmd != "" {
			if _, err := backend.Run(ctx, 20*time.Second, "wifi", cmd); err != nil {
				return nil, writeOutput{}, &simpleError{"wifi 操作失败: " + briefErr(err)}
			}
		}
		return nil, writeOutput{Message: "wifi " + p.Action + " done"}, nil
	}
	initPath := "/etc/init.d/" + p.Service
	if _, err := os.Stat(initPath); err != nil {
		return nil, writeOutput{}, &simpleError{"服务脚本不存在: " + initPath + "（当前固件未安装该服务）"}
	}
	if _, err := backend.Run(ctx, 20*time.Second, initPath, p.Action); err != nil {
		return nil, writeOutput{}, &simpleError{"服务操作失败: " + briefErr(err)}
	}
	return nil, writeOutput{Message: p.Service + " " + p.Action + " done"}, nil
}

type restartNetworkInput struct{ ConfirmInput }

func restartNetworkHandler(ctx context.Context, req *mcp.CallToolRequest, in restartNetworkInput) (*mcp.CallToolResult, writeOutput, error) {
	payload := servicePayload{Service: "network", Action: "restart"}
	_, execute, preview, err := resolveConfirm(ctx, "router.restart_network", in.ConfirmInput, payload, "重启网络服务（会短暂断网）")
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if _, err := backend.Run(ctx, 30*time.Second, "/etc/init.d/network", "restart"); err != nil {
		return nil, writeOutput{}, &simpleError{"网络重启失败: " + briefErr(err)}
	}
	return nil, writeOutput{Message: "network restarted"}, nil
}

// ---- router.wifi_control ----

type wifiControlInput struct {
	ConfirmInput
	Action string `json:"action"` // enable / disable / restart
}

type wifiPayload struct {
	Action   string   `json:"action"`
	Sections []string `json:"sections"`
	Disabled string   `json:"disabled"`
}

func wifiControlHandler(ctx context.Context, req *mcp.CallToolRequest, in wifiControlInput) (*mcp.CallToolResult, writeOutput, error) {
	action := strings.ToLower(in.Action)
	if action != "enable" && action != "disable" && action != "restart" {
		return nil, writeOutput{}, &simpleError{"action 只能是 enable/disable/restart"}
	}
	sections, err := uciSections(ctx, "wireless", "wifi-iface")
	if err != nil {
		return nil, writeOutput{}, &simpleError{"读取 wireless 配置失败: " + briefErr(err)}
	}
	if action == "restart" {
		payload := wifiPayload{Action: action, Sections: sections}
		_, execute, preview, err := resolveConfirm(ctx, "router.wifi_control", in.ConfirmInput, payload, "重载 WiFi（会短暂中断无线连接）")
		if err != nil {
			return nil, writeOutput{}, &simpleError{err.Error()}
		}
		if !execute {
			return nil, writeOutput{Preview: &preview}, nil
		}
		if _, err := backend.Run(ctx, 20*time.Second, "wifi", "reload"); err != nil {
			return nil, writeOutput{}, &simpleError{"WiFi 重载失败: " + briefErr(err)}
		}
		return nil, writeOutput{Message: "wifi reloaded"}, nil
	}

	disabled := "0"
	if action == "disable" {
		disabled = "1"
	}
	payload := wifiPayload{Action: action, Sections: sections, Disabled: disabled}
	p, execute, preview, err := resolveConfirm(ctx, "router.wifi_control", in.ConfirmInput, payload,
		fmt.Sprintf("%s 全部 AP（%d 个接口）", action, len(sections)))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("wireless"); err != nil {
		return nil, writeOutput{}, &simpleError{"备份 wireless 配置失败: " + briefErr(err)}
	}
	changes := []string{}
	for _, sec := range p.Sections {
		if err := uciSet(ctx, "wireless."+sec+".disabled", p.Disabled); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, "wireless."+sec+".disabled="+p.Disabled)
	}
	if err := uciCommit(ctx, "wireless"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if _, err := backend.Run(ctx, 20*time.Second, "wifi", "reload"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{"WiFi 重载失败: " + briefErr(err)}
	}
	return nil, writeOutput{Changes: changes, Message: "wifi " + p.Action}, nil
}

// ---- 静态租约 ----

type leasePayload struct {
	Action string `json:"action"`
	MAC    string `json:"mac"`
	IP     string `json:"ip,omitempty"`
	Name   string `json:"name,omitempty"`
}

type staticLeaseInput struct {
	ConfirmInput
	MAC  string `json:"mac"`
	IP   string `json:"ip"`
	Name string `json:"name,omitempty"`
}

func staticLeaseHandler(ctx context.Context, req *mcp.CallToolRequest, in staticLeaseInput) (*mcp.CallToolResult, writeOutput, error) {
	mac := strings.ToUpper(strings.TrimSpace(in.MAC))
	if !macRE.MatchString(mac) {
		return nil, writeOutput{}, &simpleError{"MAC 格式不合法"}
	}
	if net.ParseIP(in.IP) == nil || strings.Contains(in.IP, ":") {
		return nil, writeOutput{}, &simpleError{"ip 必须是 IPv4 地址"}
	}
	name := strings.TrimSpace(in.Name)
	if name != "" && !hostnameRE.MatchString(name) {
		return nil, writeOutput{}, &simpleError{"name 格式不合法"}
	}
	payload := leasePayload{Action: "add", MAC: mac, IP: in.IP, Name: name}
	p, execute, preview, err := resolveConfirm(ctx, "router.set_static_lease", in.ConfirmInput, payload,
		fmt.Sprintf("添加静态租约 %s -> %s (%s)", payload.MAC, payload.IP, payload.Name))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("dhcp"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	out, err := uciRun(ctx, "add", "dhcp", "host")
	if err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	sec := strings.TrimSpace(out)
	changes := []string{}
	for opt, val := range map[string]string{"mac": p.MAC, "ip": p.IP, "name": p.Name} {
		if val == "" {
			continue
		}
		if err := uciSet(ctx, "dhcp."+sec+"."+opt, val); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, "dhcp."+sec+"."+opt+"="+val)
	}
	if err := uciCommit(ctx, "dhcp"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if err := reloadService(ctx, "dnsmasq"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: changes, Message: "static lease added: " + sec}, nil
}

type removeLeaseInput struct {
	ConfirmInput
	MAC string `json:"mac"`
}

func removeLeaseHandler(ctx context.Context, req *mcp.CallToolRequest, in removeLeaseInput) (*mcp.CallToolResult, writeOutput, error) {
	mac := strings.ToUpper(strings.TrimSpace(in.MAC))
	if !macRE.MatchString(mac) {
		return nil, writeOutput{}, &simpleError{"MAC 格式不合法"}
	}
	sections, err := uciSections(ctx, "dhcp", "host")
	if err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	matched := []string{}
	for _, sec := range sections {
		for _, v := range uciListValues(ctx, "dhcp."+sec+".mac") {
			if strings.EqualFold(v, mac) {
				matched = append(matched, sec)
				break
			}
		}
	}
	if len(matched) == 0 {
		return nil, writeOutput{}, &simpleError{"未找到该 MAC 的静态租约"}
	}
	payload := leasePayload{Action: "remove", MAC: mac}
	_, execute, preview, err := resolveConfirm(ctx, "router.remove_static_lease", in.ConfirmInput, payload,
		fmt.Sprintf("删除 %s 的静态租约（%d 条）", payload.MAC, len(matched)))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("dhcp"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	changes := []string{}
	for _, sec := range matched {
		if _, err := uciRun(ctx, "delete", "dhcp."+sec); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, "delete dhcp."+sec)
	}
	if err := uciCommit(ctx, "dhcp"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if err := reloadService(ctx, "dnsmasq"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: changes, Message: "static lease removed"}, nil
}

// ---- MAC 黑名单（WiFi） ----

type macActionInput struct {
	ConfirmInput
	MAC string `json:"mac"`
}

type macFilterPayload struct {
	Action   string   `json:"action"`
	MAC      string   `json:"mac"`
	Sections []string `json:"sections"`
}

func macFilterHandler(ctx context.Context, req *mcp.CallToolRequest, in macActionInput, block bool) (*mcp.CallToolResult, writeOutput, error) {
	mac := strings.ToUpper(strings.TrimSpace(in.MAC))
	if !macRE.MatchString(mac) {
		return nil, writeOutput{}, &simpleError{"MAC 格式不合法"}
	}
	sections, err := uciSections(ctx, "wireless", "wifi-iface")
	if err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	if len(sections) == 0 {
		return nil, writeOutput{}, &simpleError{"未发现无线接口"}
	}
	action := "unblock"
	tool := "router.unblock_device"
	if block {
		action, tool = "block", "router.block_device"
	}
	payload := macFilterPayload{Action: action, MAC: mac, Sections: sections}
	p, execute, preview, err := resolveConfirm(ctx, tool, in.ConfirmInput, payload,
		fmt.Sprintf("%s %s 于 %d 个无线接口", action, mac, len(sections)))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("wireless"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	changes := []string{}
	for _, sec := range p.Sections {
		if p.Action == "block" {
			if err := uciSet(ctx, "wireless."+sec+".macfilter", "deny"); err != nil {
				return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
			}
			if _, err := uciRun(ctx, "add_list", "wireless."+sec+".maclist="+p.MAC); err != nil {
				return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
			}
		} else {
			if _, err := uciRun(ctx, "del_list", "wireless."+sec+".maclist="+p.MAC); err != nil {
				return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
			}
		}
		changes = append(changes, "wireless."+sec+": "+p.Action+" "+p.MAC)
	}
	if err := uciCommit(ctx, "wireless"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if _, err := backend.Run(ctx, 20*time.Second, "wifi", "reload"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: changes, Message: "device " + p.Action + " done"}, nil
}

func blockDeviceHandler(ctx context.Context, req *mcp.CallToolRequest, in macActionInput) (*mcp.CallToolResult, writeOutput, error) {
	return macFilterHandler(ctx, req, in, true)
}

func unblockDeviceHandler(ctx context.Context, req *mcp.CallToolRequest, in macActionInput) (*mcp.CallToolResult, writeOutput, error) {
	return macFilterHandler(ctx, req, in, false)
}

// ---- 端口转发 ----

type portForwardInput struct {
	ConfirmInput
	Name     string `json:"name"`
	Port     int    `json:"src_dport"`
	DestIP   string `json:"dest_ip"`
	DestPort int    `json:"dest_port"`
	Proto    string `json:"proto,omitempty"`
}

type portPayload struct {
	Action   string `json:"action"`
	Name     string `json:"name"`
	Port     int    `json:"src_dport"`
	DestIP   string `json:"dest_ip"`
	DestPort int    `json:"dest_port"`
	Proto    string `json:"proto"`
}

func portForwardHandler(ctx context.Context, req *mcp.CallToolRequest, in portForwardInput) (*mcp.CallToolResult, writeOutput, error) {
	name := strings.TrimSpace(in.Name)
	if !hostnameRE.MatchString(name) {
		return nil, writeOutput{}, &simpleError{"name 只能是字母数字和连字符"}
	}
	if in.Port < 1 || in.Port > 65535 || in.DestPort < 1 || in.DestPort > 65535 {
		return nil, writeOutput{}, &simpleError{"端口必须在 1-65535"}
	}
	if net.ParseIP(in.DestIP) == nil || strings.Contains(in.DestIP, ":") {
		return nil, writeOutput{}, &simpleError{"dest_ip 必须是 IPv4 地址"}
	}
	proto := strings.ToLower(in.Proto)
	if proto == "" {
		proto = "any"
	}
	if proto != "tcp" && proto != "udp" && proto != "any" {
		return nil, writeOutput{}, &simpleError{"proto 只能是 tcp/udp/any"}
	}
	payload := portPayload{Action: "add", Name: name, Port: in.Port, DestIP: in.DestIP, DestPort: in.DestPort, Proto: proto}
	summary := fmt.Sprintf("添加端口转发 %s:%d -> %s:%d (%s)", proto, in.Port, in.DestIP, in.DestPort, name)
	p, execute, preview, err := resolveConfirm(ctx, "router.add_port_forward", in.ConfirmInput, payload, summary)
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("firewall"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	out, err := uciRun(ctx, "add", "firewall", "redirect")
	if err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	sec := strings.TrimSpace(out)
	values := map[string]string{
		"name": p.Name, "src": "wan", "src_dport": strconv.Itoa(p.Port),
		"proto": p.Proto, "dest_ip": p.DestIP, "dest_port": strconv.Itoa(p.DestPort),
		"target": "DNAT", "family": "ipv4",
	}
	changes := []string{}
	for opt, val := range values {
		if err := uciSet(ctx, "firewall."+sec+"."+opt, val); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, "firewall."+sec+"."+opt+"="+val)
	}
	if err := uciCommit(ctx, "firewall"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if err := reloadService(ctx, "firewall"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: changes, Message: "port forward added: " + sec}, nil
}

type removePortInput struct {
	ConfirmInput
	Name string `json:"name"`
}

func removePortHandler(ctx context.Context, req *mcp.CallToolRequest, in removePortInput) (*mcp.CallToolResult, writeOutput, error) {
	name := strings.TrimSpace(in.Name)
	if !hostnameRE.MatchString(name) {
		return nil, writeOutput{}, &simpleError{"name 格式不合法"}
	}
	sections, err := uciSections(ctx, "firewall", "redirect")
	if err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	matched := []string{}
	for _, sec := range sections {
		for _, v := range uciListValues(ctx, "firewall."+sec+".name") {
			if v == name {
				matched = append(matched, sec)
				break
			}
		}
	}
	if len(matched) == 0 {
		return nil, writeOutput{}, &simpleError{"未找到名为 " + name + " 的端口转发"}
	}
	payload := portPayload{Action: "remove", Name: name}
	_, execute, preview, err := resolveConfirm(ctx, "router.remove_port_forward", in.ConfirmInput, payload,
		fmt.Sprintf("删除端口转发 %s（%d 条）", name, len(matched)))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("firewall"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	changes := []string{}
	for _, sec := range matched {
		if _, err := uciRun(ctx, "delete", "firewall."+sec); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, "delete firewall."+sec)
	}
	if err := uciCommit(ctx, "firewall"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if err := reloadService(ctx, "firewall"); err != nil {
		return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: changes, Message: "port forward removed"}, nil
}

// ---- DNS / 主机名 ----

type dnsInput struct {
	ConfirmInput
	Server string `json:"server"`
}

func setDNSHandler(ctx context.Context, req *mcp.CallToolRequest, in dnsInput) (*mcp.CallToolResult, writeOutput, error) {
	ip := net.ParseIP(strings.TrimSpace(in.Server))
	if ip == nil || strings.Contains(in.Server, ":") {
		return nil, writeOutput{}, &simpleError{"server 必须是 IPv4 DNS 地址"}
	}
	payload := struct {
		Action string `json:"action"`
		Server string `json:"server"`
	}{Action: "add", Server: in.Server}
	p, execute, preview, err := resolveConfirm(ctx, "router.set_dns_server", in.ConfirmInput, payload,
		fmt.Sprintf("添加上游 DNS %s", payload.Server))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	for _, v := range uciListValues(ctx, "dhcp.@dnsmasq[0].server") {
		if v == p.Server {
			return nil, writeOutput{Message: "DNS 已存在，未重复添加"}, nil
		}
	}
	if err := backupConfig("dhcp"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	if _, err := uciRun(ctx, "add_list", "dhcp.@dnsmasq[0].server="+p.Server); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	if err := uciCommit(ctx, "dhcp"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	if err := reloadService(ctx, "dnsmasq"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: []string{"dhcp.@dnsmasq[0].server+=" + p.Server}, Message: "DNS added"}, nil
}

type hostnameInput struct {
	ConfirmInput
	Hostname string `json:"hostname"`
}

func setHostnameHandler(ctx context.Context, req *mcp.CallToolRequest, in hostnameInput) (*mcp.CallToolResult, writeOutput, error) {
	if !hostnameRE.MatchString(in.Hostname) {
		return nil, writeOutput{}, &simpleError{"hostname 格式不合法"}
	}
	payload := struct {
		Action   string `json:"action"`
		Hostname string `json:"hostname"`
	}{Action: "set", Hostname: in.Hostname}
	p, execute, preview, err := resolveConfirm(ctx, "router.set_hostname", in.ConfirmInput, payload,
		fmt.Sprintf("设置主机名为 %s", payload.Hostname))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if err := backupConfig("system"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	if err := uciSet(ctx, "system.@system[0].hostname", p.Hostname); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	if err := uciCommit(ctx, "system"); err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	return nil, writeOutput{Changes: []string{"system.@system[0].hostname=" + p.Hostname}, Message: "hostname updated"}, nil
}

// ---- UCI 白名单写入与回滚 ----

type configChange struct {
	Package string `json:"package"`
	Section string `json:"section"`
	Option  string `json:"option"`
	Value   string `json:"value"`
}

type setConfigInput struct {
	ConfirmInput
	Changes []configChange `json:"changes"`
}

func setConfigHandler(ctx context.Context, req *mcp.CallToolRequest, in setConfigInput) (*mcp.CallToolResult, writeOutput, error) {
	if len(in.Changes) == 0 || len(in.Changes) > 20 {
		return nil, writeOutput{}, &simpleError{"changes 数量必须在 1-20"}
	}
	for _, c := range in.Changes {
		opts, ok := configWhitelist[c.Package]
		if !ok || !opts[c.Option] {
			return nil, writeOutput{}, &simpleError{"不允许修改 " + c.Package + "." + c.Option}
		}
		if !sectionRE.MatchString(c.Section) || strings.Contains(c.Value, "\n") {
			return nil, writeOutput{}, &simpleError{"section 或 value 格式不合法"}
		}
	}
	payload := struct {
		Action  string         `json:"action"`
		Changes []configChange `json:"changes"`
	}{Action: "set", Changes: in.Changes}
	summary := fmt.Sprintf("修改 %d 项 UCI 配置（白名单内）", len(in.Changes))
	p, execute, preview, err := resolveConfirm(ctx, "router.set_config", in.ConfirmInput, payload, summary)
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	backed := map[string]bool{}
	changes := []string{}
	pkgs := map[string]bool{}
	for _, c := range p.Changes {
		if !backed[c.Package] {
			if err := backupConfig(c.Package); err != nil {
				return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
			}
			backed[c.Package] = true
		}
		opt := c.Package + "." + c.Section + "." + c.Option
		if err := uciSet(ctx, opt, c.Value); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, opt+"="+c.Value)
		pkgs[c.Package] = true
	}
	for pkg := range pkgs {
		if err := uciCommit(ctx, pkg); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		if err := reloadByPackage(ctx, pkg); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
	}
	return nil, writeOutput{Changes: changes, Message: "uci config updated"}, nil
}

type rollbackInput struct {
	ConfirmInput
	File string `json:"file,omitempty"`
}

type rollbackPayload struct {
	File string `json:"file"`
}

func rollbackHandler(ctx context.Context, req *mcp.CallToolRequest, in rollbackInput) (*mcp.CallToolResult, writeOutput, error) {
	file := strings.TrimSpace(in.File)
	if file == "" {
		entries, err := os.ReadDir("/etc/wrtafterai/backup")
		if err != nil || len(entries) == 0 {
			return nil, writeOutput{}, &simpleError{"没有可用备份"}
		}
		names := []string{}
		for _, e := range entries {
			if e.IsDir() {
				names = append(names, e.Name())
			}
		}
		sort.Sort(sort.Reverse(sort.StringSlice(names)))
		file = names[0]
	}
	clean := filepath.Clean(file)
	if strings.Contains(clean, "..") || strings.ContainsAny(clean, "/\\") {
		return nil, writeOutput{}, &simpleError{"file 格式不合法"}
	}
	path := filepath.Join("/etc/wrtafterai/backup", clean)
	if _, err := os.Stat(path); err != nil {
		return nil, writeOutput{}, &simpleError{"备份不存在: " + clean}
	}
	payload := rollbackPayload{File: clean}
	p, execute, preview, err := resolveConfirm(ctx, "router.config_rollback", in.ConfirmInput, payload,
		fmt.Sprintf("从备份 %s 恢复配置", clean))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	entries, err := os.ReadDir(filepath.Join("/etc/wrtafterai/backup", p.File))
	if err != nil {
		return nil, writeOutput{}, &simpleError{briefErr(err)}
	}
	changes := []string{}
	pkgs := map[string]bool{}
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join("/etc/wrtafterai/backup", p.File, e.Name()))
		if err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		if err := os.WriteFile(filepath.Join("/etc/config", e.Name()), b, 0o644); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
		changes = append(changes, "restore /etc/config/"+e.Name())
		pkgs[e.Name()] = true
	}
	for pkg := range pkgs {
		if err := reloadByPackage(ctx, pkg); err != nil {
			return nil, writeOutput{Changes: changes}, &simpleError{briefErr(err)}
		}
	}
	return nil, writeOutput{Changes: changes, Message: "config restored from " + p.File}, nil
}

// RegisterWriteTools 注册全部受控写工具。
func RegisterWriteTools(s *mcp.Server, g *Guard) {
	type registration struct {
		spec Spec
		tool *mcp.Tool
	}

	regs := []registration{
		{Spec{"router.service_control", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.service_control", Description: "Start/stop/restart/enable/disable a whitelisted service. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.restart_network", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.restart_network", Description: "Restart the network service. Causes brief outage. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.wifi_control", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.wifi_control", Description: "Enable/disable/reload all AP interfaces. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.set_static_lease", policy.LevelWrite, RiskSafe}, &mcp.Tool{
			Name: "router.set_static_lease", Description: "Add a DHCP static lease by MAC/IP/name. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.remove_static_lease", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.remove_static_lease", Description: "Remove DHCP static leases matching a MAC. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.block_device", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.block_device", Description: "Add a MAC to the WiFi deny list on all APs. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.unblock_device", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.unblock_device", Description: "Remove a MAC from the WiFi deny list. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.add_port_forward", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.add_port_forward", Description: "Add a WAN-to-LAN IPv4 DNAT rule. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.remove_port_forward", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.remove_port_forward", Description: "Remove port forward rules by name. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.set_dns_server", policy.LevelWrite, RiskSafe}, &mcp.Tool{
			Name: "router.set_dns_server", Description: "Add an IPv4 upstream DNS server to dnsmasq. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.set_hostname", policy.LevelWrite, RiskSafe}, &mcp.Tool{
			Name: "router.set_hostname", Description: "Set the router hostname. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.set_config", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.set_config", Description: "Apply whitelisted UCI changes with automatic backup. Dry-run first; requires write token and confirm=true."}},
		{Spec{"router.config_rollback", policy.LevelWrite, RiskDanger}, &mcp.Tool{
			Name: "router.config_rollback", Description: "Restore /etc/config from a timestamped backup. Dry-run first; requires write token and confirm=true."}},
	}

	AddGuardedTool(g, s, regs[0].spec, regs[0].tool, serviceControlHandler)
	AddGuardedTool(g, s, regs[1].spec, regs[1].tool, restartNetworkHandler)
	AddGuardedTool(g, s, regs[2].spec, regs[2].tool, wifiControlHandler)
	AddGuardedTool(g, s, regs[3].spec, regs[3].tool, staticLeaseHandler)
	AddGuardedTool(g, s, regs[4].spec, regs[4].tool, removeLeaseHandler)
	AddGuardedTool(g, s, regs[5].spec, regs[5].tool, blockDeviceHandler)
	AddGuardedTool(g, s, regs[6].spec, regs[6].tool, unblockDeviceHandler)
	AddGuardedTool(g, s, regs[7].spec, regs[7].tool, portForwardHandler)
	AddGuardedTool(g, s, regs[8].spec, regs[8].tool, removePortHandler)
	AddGuardedTool(g, s, regs[9].spec, regs[9].tool, setDNSHandler)
	AddGuardedTool(g, s, regs[10].spec, regs[10].tool, setHostnameHandler)
	AddGuardedTool(g, s, regs[11].spec, regs[11].tool, setConfigHandler)
	AddGuardedTool(g, s, regs[12].spec, regs[12].tool, rollbackHandler)
}
