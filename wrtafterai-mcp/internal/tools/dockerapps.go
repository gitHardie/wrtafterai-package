// dockerapps.go：Docker 管理与「一句话部署应用」能力。
// 设计前提：Docker 是固件编译依赖，不在运行时安装 apk 包；
// 所有写操作沿用 dry-run / change_id / confirm 纪律，并带 watchdog 事务回滚。
package tools

import (
	"context"
	"encoding/json"
	"fmt"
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

// appRecipe 是内置白名单部署模板：Agent 只需说「装一个存照片的 NAS」，
// 由 Skill 映射到 app id，不允许任意镜像或任意 docker run 参数。
type appRecipe struct {
	ID            string
	Title         string
	Image         string
	Container     string
	VolumeName    string
	VolumeTarget  string
	ContainerPort int
	HostPort      int
	HealthPath    string
	Note          string
}

var appRecipes = map[string]appRecipe{
	"newapi": {
		ID: "newapi", Title: "New API 模型网关（统一 API 入口）",
		Image: "calciumion/new-api:latest", Container: "wrtafterai-newapi",
		VolumeName: "newapi", VolumeTarget: "/data", ContainerPort: 3000, HostPort: 3000,
		HealthPath: "/", Note: "与 LuCI「服务 → AI 网关」共用同一容器名；建议优先用向导部署。",
	},
	"filebrowser": {
		ID: "filebrowser", Title: "FileBrowser 轻量 NAS（文件/照片存放与分享）",
		Image: "filebrowser/filebrowser:latest", Container: "wrtafterai-filebrowser",
		VolumeName: "filebrowser", VolumeTarget: "/srv", ContainerPort: 80, HostPort: 8080,
		HealthPath: "/", Note: "单容器、无数据库，照片与文件放在独立数据分区；首次登录默认凭据见上游镜像说明。",
	},
	"photoprism": {
		ID: "photoprism", Title: "PhotoPrism 照片管理（SQLite 单容器）",
		Image: "photoprism/photoprism:latest", Container: "wrtafterai-photoprism",
		VolumeName: "photoprism", VolumeTarget: "/photoprism/storage", ContainerPort: 2342, HostPort: 2342,
		HealthPath: "/", Note: "资源占用较高，建议 4 核 / 4GB 以上；需较多初始索引时间。",
	},
}

var containerNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,48}$`)

const dockerTxnDir = "/tmp/wrtafterai-mcp/docker-deploy"
const dockerTxnTimeout = 900 // watchdog 回滚阈值（秒）

func dockerRun(ctx context.Context, timeout time.Duration, args ...string) (string, error) {
	return backend.Run(ctx, timeout, "docker", args...)
}

func dockerReady(ctx context.Context) bool {
	_, err := dockerRun(ctx, 8*time.Second, "info")
	return err == nil
}

// dockerDataRoot 读取 dockerd.globals.data_root（与 luci-app-dockerman 一致）。
func dockerDataRoot(ctx context.Context) string {
	v, err := backend.UCIGet(ctx, "dockerd.globals.data_root")
	if err != nil || strings.TrimSpace(v) == "" {
		return "/opt/docker"
	}
	return strings.Trim(v, "'\"")
}

// isSystemOverlay 判断目录是否落在 4G 系统分区 / overlay / tmpfs 上。
// 取包含目标路径的最长挂载点，再看其源设备与文件系统类型。
func isSystemOverlay(path string) bool {
	b, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return true // 读不到就保守拒绝
	}
	best, src, fs := "", "", ""
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) < 3 || !strings.HasPrefix(path, f[1]) || len(f[1]) <= len(best) {
			continue
		}
		best, src, fs = f[1], f[0], f[2]
	}
	if best == "" || best == "/" || best == "/overlay" || best == "/rom" {
		return true
	}
	for _, p := range []string{"overlay", "overlayfs", "/dev/loop", "tmpfs", "rootfs"} {
		if strings.HasPrefix(src, p) || strings.HasPrefix(fs, p) {
			return true
		}
	}
	return false
}

func lanIP(ctx context.Context) string {
	v, err := backend.UCIGet(ctx, "network.lan.ipaddr")
	if err != nil || strings.TrimSpace(v) == "" {
		return "127.0.0.1"
	}
	return strings.Trim(v, "'\"")
}

// ---- router.docker_status ----

type dockerStatusOutput struct {
	DockerAvailable bool   `json:"docker_available"`
	DataRoot        string `json:"data_root"`
	DataOnSystem    bool   `json:"data_on_system_partition"`
	LanIP           string `json:"lan_ip"`
	Note            string `json:"note,omitempty"`
	Images          int    `json:"images,omitempty"`
	Containers      int    `json:"containers,omitempty"`
	PendingTxn      string `json:"pending_txn,omitempty"`
}

func dockerStatusHandler(ctx context.Context, req *mcp.CallToolRequest, in struct{}) (*mcp.CallToolResult, dockerStatusOutput, error) {
	var out dockerStatusOutput
	out.DataRoot = dockerDataRoot(ctx)
	out.DataOnSystem = isSystemOverlay(out.DataRoot)
	out.LanIP = lanIP(ctx)
	out.DockerAvailable = dockerReady(ctx)
	if !out.DockerAvailable {
		out.Note = "Docker 未运行或未内置；它是固件编译依赖，不会在运行时通过 apk 安装。"
	}
	if out.DataOnSystem {
		out.Note = "Docker 数据目录仍在系统 4G 分区，请先配置独立数据分区再部署应用。"
	}
	if out.DockerAvailable {
		if s, err := dockerRun(ctx, 10*time.Second, "images", "-q"); err == nil {
			out.Images = len(nonEmptyLines(s))
		}
		if s, err := dockerRun(ctx, 10*time.Second, "ps", "-aq"); err == nil {
			out.Containers = len(nonEmptyLines(s))
		}
	}
	if f, err := os.ReadDir(dockerTxnDir); err == nil {
		for _, e := range f {
			if strings.HasSuffix(e.Name(), ".json") {
				out.PendingTxn = e.Name()
				break
			}
		}
	}
	return nil, out, nil
}

func nonEmptyLines(s string) []string {
	var out []string
	for _, l := range strings.Split(s, "\n") {
		if strings.TrimSpace(l) != "" {
			out = append(out, strings.TrimSpace(l))
		}
	}
	return out
}

// ---- router.docker_app_catalog ----

type catalogEntry struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Image    string `json:"image"`
	HostPort int    `json:"default_port"`
	Volume   string `json:"volume_name"`
	Note     string `json:"note,omitempty"`
}
type dockerCatalogOutput struct {
	Apps []catalogEntry `json:"apps"`
	Hint string         `json:"hint"`
}

func dockerCatalogHandler(ctx context.Context, req *mcp.CallToolRequest, in struct{}) (*mcp.CallToolResult, dockerCatalogOutput, error) {
	out := dockerCatalogOutput{
		Hint: "用 router.docker_deploy_app 传 app=<id> 即可一句话部署；只允许这些内置模板，不接受任意镜像。",
	}
	ids := make([]string, 0, len(appRecipes))
	for id := range appRecipes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		r := appRecipes[id]
		out.Apps = append(out.Apps, catalogEntry{
			ID: id, Title: r.Title, Image: r.Image,
			HostPort: r.HostPort, Volume: r.VolumeName, Note: r.Note,
		})
	}
	return nil, out, nil
}

// ---- router.docker_container_action ----

type dockerActionInput struct {
	ConfirmInput
	Name   string `json:"name" jsonschema:"container name"`
	Action string `json:"action" jsonschema:"start | stop | restart"`
}
type dockerActionPayload struct {
	Name   string `json:"name"`
	Action string `json:"action"`
}

func dockerActionHandler(ctx context.Context, req *mcp.CallToolRequest, in dockerActionInput) (*mcp.CallToolResult, writeOutput, error) {
	name := strings.ToLower(strings.TrimSpace(in.Name))
	if !containerNameRE.MatchString(name) {
		return nil, writeOutput{}, &simpleError{"容器名格式不合法"}
	}
	action := strings.ToLower(in.Action)
	if action != "start" && action != "stop" && action != "restart" {
		return nil, writeOutput{}, &simpleError{"action 只能是 start/stop/restart"}
	}
	p, execute, preview, err := resolveConfirm(ctx, "router.docker_container_action", in.ConfirmInput,
		dockerActionPayload{Name: name, Action: action},
		fmt.Sprintf("对 Docker 容器 %s 执行 %s", name, action))
	if err != nil {
		return nil, writeOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, writeOutput{Preview: &preview}, nil
	}
	if _, err := dockerRun(ctx, 60*time.Second, p.Action, p.Name); err != nil {
		return nil, writeOutput{}, &simpleError{"容器操作失败: " + briefErr(err)}
	}
	return nil, writeOutput{Message: p.Name + " " + p.Action + " done"}, nil
}

// ---- router.docker_deploy_app：一句话部署 + 事务回滚 ----

type dockerDeployInput struct {
	ConfirmInput
	App  string `json:"app" jsonschema:"app id from router.docker_app_catalog"`
	Port int    `json:"port,omitempty" jsonschema:"optional LAN host port (1-65535)"`
}
type dockerDeployPayload struct {
	App       string `json:"app"`
	Port      int    `json:"port"`
	Image     string `json:"image"`
	Container string `json:"container"`
}
type dockerDeployOutput struct {
	Preview    *PreviewResult `json:"preview,omitempty"`
	App        string         `json:"app,omitempty"`
	Container  string         `json:"container,omitempty"`
	URL        string         `json:"url,omitempty"`
	DataPath   string         `json:"data_path,omitempty"`
	RolledBack bool           `json:"rolled_back,omitempty"`
	Message    string         `json:"message,omitempty"`
}

type dockerTxn struct {
	ID         string `json:"id"`
	App        string `json:"app"`
	Container  string `json:"container"`
	BackupName string `json:"backup_name"`
	Image      string `json:"image"`
	Port       int    `json:"port"`
	Started    int64  `json:"started"`
	Stage      string `json:"stage"`
	NewCreated bool   `json:"new_created"`
}

func writeTxn(t dockerTxn) error {
	if err := os.MkdirAll(dockerTxnDir, 0o700); err != nil {
		return err
	}
	b, _ := json.Marshal(t)
	return os.WriteFile(filepath.Join(dockerTxnDir, t.ID+".json"), b, 0o600)
}
func readTxn(id string) (dockerTxn, error) {
	var t dockerTxn
	b, err := os.ReadFile(filepath.Join(dockerTxnDir, id+".json"))
	if err != nil {
		return t, err
	}
	return t, json.Unmarshal(b, &t)
}
func dropTxn(id string) { _ = os.Remove(filepath.Join(dockerTxnDir, id+".json")) }

// rollbackDockerApp 只动 Docker 容器与自有事务文件，不碰 UCI 网络/防火墙/系统分区。
func rollbackDockerApp(ctx context.Context, t dockerTxn, reason string) string {
	msg := []string{reason}
	if t.NewCreated {
		if _, err := dockerRun(ctx, 60*time.Second, "rm", "-f", t.Container); err != nil {
			msg = append(msg, "删除新容器失败: "+briefErr(err))
		}
	}
	if t.BackupName != "" {
		_, _ = dockerRun(ctx, 30*time.Second, "rm", "-f", t.Container)
		if _, err := dockerRun(ctx, 30*time.Second, "rename", t.BackupName, t.Container); err == nil {
			_, _ = dockerRun(ctx, 60*time.Second, "start", t.Container)
			msg = append(msg, "已恢复原容器")
		} else {
			msg = append(msg, "原容器恢复失败: "+briefErr(err))
		}
	}
	dropTxn(t.ID)
	logWatchdog("rollback " + t.ID + ": " + strings.Join(msg, "; "))
	return strings.Join(msg, "; ")
}

func logWatchdog(line string) {
	_ = os.MkdirAll(dockerTxnDir, 0o700)
	f, err := os.OpenFile(filepath.Join(dockerTxnDir, "watchdog.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "%s %s\n", time.Now().Format(time.RFC3339), line)
}

// watchdogDockerApps 扫描超时事务并回滚；由 RegisterAll 起一个 goroutine 每 60s 执行一次。
func watchdogDockerApps() {
	entries, err := os.ReadDir(dockerTxnDir)
	if err != nil {
		return
	}
	ctx := context.Background()
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		t, err := readTxn(strings.TrimSuffix(e.Name(), ".json"))
		if err != nil || time.Now().Unix()-t.Started <= dockerTxnTimeout {
			continue
		}
		rollbackDockerApp(ctx, t, "watchdog: 事务超时自动回滚")
	}
}

func dockerDeployHandler(ctx context.Context, req *mcp.CallToolRequest, in dockerDeployInput) (*mcp.CallToolResult, dockerDeployOutput, error) {
	var out dockerDeployOutput
	app := strings.ToLower(strings.TrimSpace(in.App))
	r, ok := appRecipes[app]
	if !ok {
		return nil, out, &simpleError{"未知 app，请先调用 router.docker_app_catalog 查看内置模板"}
	}
	port := in.Port
	if port == 0 {
		port = r.HostPort
	}
	if port < 1 || port > 65535 {
		return nil, out, &simpleError{"端口必须在 1-65535"}
	}
	dataRoot := dockerDataRoot(ctx)
	if isSystemOverlay(dataRoot) {
		return nil, out, &simpleError{"Docker 数据目录仍在系统 4G 分区，请先在「服务 → AI 网关」配置独立数据分区"}
	}
	if !dockerReady(ctx) {
		return nil, out, &simpleError{"dockerd 未就绪；它是固件编译依赖，不会在运行时安装 apk 包"}
	}
	// 端口占用检查（同 LAN 地址上的容器端口）
	if ps, err := dockerRun(ctx, 10*time.Second, "ps", "--format", "{{.Ports}}"); err == nil {
		for _, line := range nonEmptyLines(ps) {
			if strings.Contains(line, ":"+strconv.Itoa(port)+"->") {
				return nil, out, &simpleError{fmt.Sprintf("端口 %d 已被其他容器占用，请换一个 port", port)}
			}
		}
	}
	p, execute, preview, err := resolveConfirm(ctx, "router.docker_deploy_app", in.ConfirmInput,
		dockerDeployPayload{App: app, Port: port, Image: r.Image, Container: r.Container},
		fmt.Sprintf("部署 %s（%s），LAN 端口 %d，数据卷 %s/%s", r.Title, r.Image, port, dataRoot, r.VolumeName))
	if err != nil {
		return nil, out, &simpleError{err.Error()}
	}
	if !execute {
		out.Preview = &preview
		return nil, out, nil
	}

	ip := lanIP(ctx)
	dataPath := filepath.Join(dataRoot, p.App)
	if err := os.MkdirAll(dataPath, 0o755); err != nil {
		return nil, out, &simpleError{"创建数据目录失败: " + briefErr(err)}
	}
	txn := dockerTxn{
		ID:  fmt.Sprintf("%s-%d", p.App, time.Now().Unix()),
		App: p.App, Container: p.Container, Image: p.Image,
		Port: p.Port, Started: time.Now().Unix(), Stage: "backup",
	}
	// 备份旧容器 inspect，并通过改名保留旧容器，失败时可原样恢复。
	if s, err := dockerRun(ctx, 15*time.Second, "inspect", p.Container); err == nil {
		_ = os.WriteFile(filepath.Join(dataPath, "backup-"+txn.ID+".json"), []byte(s), 0o600)
		backupName := p.Container + "-wa-backup-" + strconv.FormatInt(time.Now().Unix(), 10)
		if _, err := dockerRun(ctx, 30*time.Second, "rename", p.Container, backupName); err != nil {
			return nil, out, &simpleError{"旧容器改名失败: " + briefErr(err)}
		}
		txn.BackupName = backupName
	}
	if err := writeTxn(txn); err != nil {
		if txn.BackupName != "" {
			_, _ = dockerRun(ctx, 30*time.Second, "rename", txn.BackupName, p.Container)
		}
		return nil, out, &simpleError{"事务状态写入失败: " + briefErr(err)}
	}

	fail := func(stage string, e error) (*mcp.CallToolResult, dockerDeployOutput, error) {
		txn.Stage = stage
		msg := rollbackDockerApp(ctx, txn, stage+" 失败，自动回滚")
		out.RolledBack = true
		out.Message = msg
		return nil, out, &simpleError{stage + "失败: " + briefErr(e) + "（" + msg + "）"}
	}

	txn.Stage = "pull"
	_ = writeTxn(txn)
	if _, err := dockerRun(ctx, 600*time.Second, "pull", p.Image); err != nil {
		return fail("镜像拉取", err)
	}

	txn.Stage = "run"
	_ = writeTxn(txn)
	args := []string{"run", "-d", "--name", p.Container, "--restart", "unless-stopped",
		"-p", fmt.Sprintf("%s:%d:%d", ip, p.Port, r.ContainerPort),
		"-v", dataPath + ":" + r.VolumeTarget}
	if p.App == "photoprism" {
		args = append(args, "-e", "PHOTOPRISM_DATABASE_DRIVER=sqlite")
	}
	args = append(args, p.Image)
	if _, err := dockerRun(ctx, 120*time.Second, args...); err != nil {
		return fail("容器启动", err)
	}
	txn.NewCreated = true
	txn.Stage = "health"
	_ = writeTxn(txn)

	url := fmt.Sprintf("http://%s:%d%s", ip, p.Port, r.HealthPath)
	healthy := false
	for i := 0; i < 15; i++ {
		if _, err := backend.Run(ctx, 4*time.Second, "wget", "-q", "-T", "2", "-O", "-", url); err == nil {
			healthy = true
			break
		}
		time.Sleep(2 * time.Second)
	}
	if !healthy {
		return fail("健康检查", fmt.Errorf("容器未通过 HTTP 健康检查（%s）", url))
	}
	if txn.BackupName != "" {
		_, _ = dockerRun(ctx, 60*time.Second, "rm", "-f", txn.BackupName)
	}
	dropTxn(txn.ID)
	logWatchdog("deploy ok " + txn.ID + " " + url)
	out.App, out.Container, out.URL, out.DataPath = p.App, p.Container, url, dataPath
	out.Message = "部署完成，数据保存在 " + dataPath + "；失败可回滚，watchdog 会兜底超时事务。"
	return nil, out, nil
}

// RegisterDockerApps 注册 Docker 管理与一句话部署工具。
func RegisterDockerApps(s *mcp.Server, g *Guard) {
	AddGuardedTool(g, s, Spec{Name: "router.docker_status", Level: policy.LevelReadonly, Risk: RiskSafe}, &mcp.Tool{
		Name:        "router.docker_status",
		Description: "Docker daemon, data_root (must be a dedicated partition), image/container counts and pending deploy transactions.",
	}, dockerStatusHandler)

	AddGuardedTool(g, s, Spec{Name: "router.docker_app_catalog", Level: policy.LevelReadonly, Risk: RiskSafe}, &mcp.Tool{
		Name:        "router.docker_app_catalog",
		Description: "List whitelisted one-command Docker app templates (New API, FileBrowser, PhotoPrism).",
	}, dockerCatalogHandler)

	AddGuardedTool(g, s, Spec{Name: "router.docker_container_action", Level: policy.LevelWrite, Risk: RiskModerate}, &mcp.Tool{
		Name:        "router.docker_container_action",
		Description: "Start/stop/restart an existing Docker container by name. Dry-run first; requires write token and confirm=true.",
	}, dockerActionHandler)

	AddGuardedTool(g, s, Spec{Name: "router.docker_deploy_app", Level: policy.LevelWrite, Risk: RiskModerate}, &mcp.Tool{
		Name:        "router.docker_deploy_app",
		Description: "Deploy a whitelisted app (app id from docker_app_catalog) in one step: pull image, create LAN-only container on the dedicated data partition, health check, auto-rollback on failure. Dry-run first; requires write token and confirm=true.",
	}, dockerDeployHandler)

	startDockerWatchdog()
}
