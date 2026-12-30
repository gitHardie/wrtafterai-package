package tools

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

func TestParseLsblkRaw(t *testing.T) {
	// -nrpo 输出：无表头、完整设备路径、无树形字符；尾部 MOUNTPOINT 为空时仅 3 列
	raw := "/dev/sda 238.5G disk  \n" +
		"/dev/sda1 512M part vfat /boot\n" +
		"/dev/sda2 238G part ext4 /mnt/data\n" +
		"/dev/└─sdb1 1G part ext4 /mnt/bad\n"
	devs := parseLsblkRaw(raw)
	if len(devs) != 3 {
		t.Fatalf("got %d devices, want 3: %+v", len(devs), devs)
	}
	if devs[0]["name"] != "sda" || devs[0]["fstype"] != "" {
		t.Fatalf("disk row mismatch: %+v", devs[0])
	}
	if devs[1]["name"] != "sda1" || devs[1]["fstype"] != "vfat" || devs[1]["mountpoint"] != "/boot" {
		t.Fatalf("partition row mismatch: %+v", devs[1])
	}
}

func TestDiskListHandlerUsesRawLsblk(t *testing.T) {
	var called string
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		if name == "lsblk" {
			called = name + " " + strings.Join(args, " ")
			return []byte("/dev/sda 238.5G disk  \n/dev/sda1 512M part vfat /boot\n"), nil
		}
		return nil, errors.New("not found")
	})
	defer restore()

	_, out, err := diskListHandler(context.Background(), nil, diskListInput{})
	if err != nil {
		t.Fatalf("handler error: %v", err)
	}
	if called != "lsblk -nrpo NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT" {
		t.Fatalf("unexpected lsblk invocation: %q", called)
	}
	if len(out.Devices) != 2 || out.Devices[1]["name"] != "sda1" {
		t.Fatalf("unexpected devices: %+v", out.Devices)
	}
}

func TestServiceWhitelistMatchesFirmware(t *testing.T) {
	if !serviceWhitelist["tailscale"] {
		t.Fatal("tailscale init script exists in firmware; whitelist must include it")
	}
	if serviceWhitelist["tailscaled"] {
		t.Fatal("tailscaled init script does not exist in firmware")
	}
}

func TestErrNoWirelessMessage(t *testing.T) {
	err := errNoWireless(errors.New(`executable file not found in $PATH`))
	if !strings.Contains(err.Error(), "iwinfo") || !strings.Contains(err.Error(), "x86") {
		t.Fatalf("unclear wireless error: %v", err)
	}
}

func TestParseIperf3JSON(t *testing.T) {
	raw := `{"end":{"sum_received":{"bits_per_second":94371840},"sum_sent":{"bits_per_second":20971520}}}`
	dl, ul, ok := parseIperf3JSON(raw)
	if !ok || dl != 94.37184 || ul != 20.97152 {
		t.Fatalf("got dl=%v ul=%v ok=%v", dl, ul, ok)
	}
	if _, _, ok := parseIperf3JSON(`{"end":{}}`); ok {
		t.Fatal("empty end should fail")
	}
	if _, _, ok := parseIperf3JSON(`not json`); ok {
		t.Fatal("invalid json should fail")
	}
}

func TestSpeedTestIperf3AndValidation(t *testing.T) {
	oldLook := lookPath
	lookPath = func(name string) (string, error) {
		if name == "iperf3" {
			return "/usr/bin/iperf3", nil
		}
		return "", errors.New("not found")
	}
	defer func() { lookPath = oldLook }()

	var called string
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		called = name + " " + strings.Join(args, " ")
		return []byte(`{"end":{"sum_received":{"bits_per_second":100000000},"sum_sent":{"bits_per_second":20000000}}}`), nil
	})
	defer restore()

	_, out, err := speedTestHandler(context.Background(), nil, speedTestInput{Server: "192.168.1.10:5201"})
	if err != nil {
		t.Fatalf("speedtest error: %v", err)
	}
	if called != "/usr/bin/iperf3 -c 192.168.1.10:5201 -J -t 3" {
		t.Fatalf("unexpected iperf3 command: %q", called)
	}
	if out.Tool != "iperf3" || out.DownloadMbps != 100 || out.UploadMbps != 20 {
		t.Fatalf("unexpected result: %+v", out)
	}

	if _, _, err := speedTestHandler(context.Background(), nil, speedTestInput{Server: "1.2.3.4; rm -rf /"}); err == nil {
		t.Fatal("malformed server should be rejected")
	}
}
