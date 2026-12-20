package tools

import (
	"context"
	"testing"

	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestWriteToolSpecsAreRegistered(t *testing.T) {
	s := mcp.NewServer(&mcp.Implementation{Name: "spec-test", Version: "0.0.0"}, nil)
	RegisterAll(s, &Deps{})

	for _, name := range []string{
		"router.disk_mount", "router.disk_unmount", "router.service_control",
		"router.restart_network", "router.wifi_control", "router.set_static_lease",
		"router.remove_static_lease", "router.block_device", "router.unblock_device",
		"router.add_port_forward", "router.remove_port_forward", "router.set_dns_server",
		"router.set_hostname", "router.set_config", "router.config_rollback",
		// V0.2 网络调度 QoS 三件套
		"router.net_qos_preview", "router.net_qos_apply", "router.net_qos_rollback",
	} {
		spec, ok := Specs[name]
		if !ok {
			t.Errorf("missing spec: %s", name)
			continue
		}
		if spec.Level != policy.LevelWrite {
			t.Errorf("%s level = %s, want write", name, spec.Level)
		}
	}
}

func TestConfirmFlowIsSingleUse(t *testing.T) {
	ctx := policy.WithToken(context.Background(), &policy.Token{Name: "agent", Level: policy.LevelWrite})
	payload := struct {
		Hostname string `json:"hostname"`
	}{Hostname: "wrtafterai"}

	_, execute, preview, err := resolveConfirm(ctx, "router.set_hostname", ConfirmInput{}, payload, "set hostname")
	if err != nil {
		t.Fatalf("dry-run: %v", err)
	}
	if execute {
		t.Fatal("dry-run must not execute")
	}
	if preview.ChangeID == "" || !preview.DryRun {
		t.Fatalf("bad preview: %+v", preview)
	}

	raw, _, ok := pending.Consume(preview.ChangeID, "router.set_hostname", "agent")
	if !ok || len(raw) == 0 {
		t.Fatal("first confirm failed")
	}
	if _, _, ok := pending.Consume(preview.ChangeID, "router.set_hostname", "agent"); ok {
		t.Fatal("change_id must be single use")
	}
}

func TestPolicyLevelGate(t *testing.T) {
	pol := policy.New([]policy.Token{
		{Name: "ro", Key: "k1", Level: policy.LevelReadonly},
		{Name: "rw", Key: "k2", Level: policy.LevelWrite},
	})
	ro, _, _ := pol.Auth("127.0.0.1", "k1")
	rw, _, _ := pol.Auth("127.0.0.1", "k2")
	if pol.Allowed(ro, policy.LevelWrite) {
		t.Fatal("readonly token must not use write tools")
	}
	if !pol.Allowed(rw, policy.LevelWrite) {
		t.Fatal("write token must use write tools")
	}
}
