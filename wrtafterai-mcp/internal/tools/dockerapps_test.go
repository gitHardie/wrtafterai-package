package tools

import (
	"context"
	"os"
	"strings"
	"testing"
)

func TestDockerCatalogWhitelist(t *testing.T) {
	_, out, err := dockerCatalogHandler(context.Background(), nil, struct{}{})
	if err != nil {
		t.Fatalf("catalog: %v", err)
	}
	if len(out.Apps) != 3 {
		t.Fatalf("apps = %d, want 3", len(out.Apps))
	}
	seen := map[string]bool{}
	for _, a := range out.Apps {
		seen[a.ID] = true
		if a.Image == "" || a.HostPort < 1 || a.Volume == "" {
			t.Errorf("incomplete recipe: %+v", a)
		}
	}
	for _, id := range []string{"newapi", "filebrowser", "photoprism"} {
		if !seen[id] {
			t.Errorf("missing recipe %s", id)
		}
	}
}

func TestDockerDeployRejectsUnknownAppAndBadPort(t *testing.T) {
	_, _, err := dockerDeployHandler(context.Background(), nil, dockerDeployInput{App: "arbitrary-image"})
	if err == nil || !strings.Contains(err.Error(), "未知 app") {
		t.Errorf("unknown app should be rejected, got %v", err)
	}
	_, _, err = dockerDeployHandler(context.Background(), nil, dockerDeployInput{App: "filebrowser", Port: 70000})
	if err == nil || !strings.Contains(err.Error(), "端口") {
		t.Errorf("bad port should be rejected, got %v", err)
	}
}

func TestDockerContainerActionValidation(t *testing.T) {
	for _, in := range []dockerActionInput{
		{Name: "bad name!", Action: "start"},
		{Name: "wrtafterai-newapi", Action: "rm"},
		{Name: "", Action: "restart"},
	} {
		if _, _, err := dockerActionHandler(context.Background(), nil, in); err == nil {
			t.Errorf("expected rejection for %+v", in)
		}
	}
}

func TestDockerTxnRoundTrip(t *testing.T) {
	txn := dockerTxn{ID: "unittest-txn", App: "filebrowser", Container: "wrtafterai-filebrowser",
		BackupName: "wrtafterai-filebrowser-wa-backup-1", Image: "filebrowser/filebrowser:latest",
		Port: 8080, Started: 1, Stage: "pull"}
	if err := writeTxn(txn); err != nil {
		t.Fatalf("write txn: %v", err)
	}
	defer os.Remove(dockerTxnDir + "/unittest-txn.json")
	got, err := readTxn(txn.ID)
	if err != nil {
		t.Fatalf("read txn: %v", err)
	}
	if got.Container != txn.Container || got.Port != txn.Port || got.BackupName != txn.BackupName {
		t.Errorf("txn mismatch: %+v", got)
	}
	dropTxn(txn.ID)
	if _, err := readTxn(txn.ID); err == nil {
		t.Error("txn should be removed")
	}
}

func TestNonEmptyLines(t *testing.T) {
	if got := nonEmptyLines("a\n\n b \n"); len(got) != 2 || got[1] != "b" {
		t.Errorf("unexpected: %v", got)
	}
}
