// Package server：serve 模式（streamable HTTP + Bearer 认证 / stdio 本地模式）。
package server

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/audit"
	"github.com/gitHardie/wrtafterai-mcp/internal/config"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/gitHardie/wrtafterai-mcp/internal/tools"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Run 子命令入口。args 为 serve 之后的参数。
func Run(args []string, version string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	stdio := fs.Bool("stdio", false, "serve over stdio (local CLI agents)")
	// HTTP 始终是默认传输；保留 --http 以兼容既有 init 脚本与文档。
	httpMode := fs.Bool("http", true, "serve streamable HTTP (default)")
	dev := fs.Bool("dev", false, "dev mode: allow env-token WRT_MCP_DEV_TOKEN=name=key:readonly|write")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*httpMode && !*stdio {
		return fmt.Errorf("--http=false requires --stdio; HTTP is the default transport")
	}

	cfg, err := config.Load()
	if err != nil {
		return err
	}
	// dev token 不写 UCI，重载时必须保留，避免 SIGHUP 后失效
	extraTokens := []policy.Token{}
	if *dev {
		if v := os.Getenv("WRT_MCP_DEV_TOKEN"); v != "" {
			name, rest, ok := strings.Cut(v, "=")
			key, lvl, ok2 := strings.Cut(rest, ":")
			if !ok || !ok2 || name == "" || key == "" {
				return fmt.Errorf("invalid WRT_MCP_DEV_TOKEN, expected name=key:readonly|write")
			}
			level := policy.ParseLevel(lvl)
			extraTokens = append(extraTokens, policy.Token{Name: name, Key: key, Level: level})
			log.Printf("dev token enabled: name=%s level=%s (do not use in production)", name, level)
		}
	}
	cfg.Tokens = append(cfg.Tokens, extraTokens...)

	auditLog, err := audit.New(cfg.Audit)
	if err != nil {
		log.Printf("audit disabled: %v", err)
	}
	pol := policy.New(cfg.Tokens)

	// token 经 CLI/LuCI 写入 UCI 后发 SIGHUP，进程内立即生效，无需重启服务。
	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)
	go func() {
		for range reload {
			fresh, err := config.Load()
			if err != nil {
				log.Printf("token reload failed: %v", err)
				continue
			}
			tokens := append(fresh.Tokens, extraTokens...)
			pol.ReplaceTokens(tokens)
			log.Printf("tokens reloaded: %d", len(tokens))
		}
	}()

	server := mcp.NewServer(&mcp.Implementation{
		Name:    "wrtafterai-mcp",
		Version: version,
	}, nil)

	deps := &tools.Deps{
		Audit: auditLog,
		Guard: &tools.Guard{Pol: pol, Audit: auditLog},
	}
	// 全部工具域由 RegisterAll 收口；system 域只注册一次。
	tools.RegisterAll(server, deps)

	if *stdio {
		// stdio 是本机受信任通道，注入一个合成的 write 身份供工具级 ACL 校验。
		ctx := policy.WithToken(context.Background(), &policy.Token{Name: "stdio", Level: policy.LevelWrite})
		return server.Run(ctx, &mcp.StdioTransport{})
	}

	h := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server },
		&mcp.StreamableHTTPOptions{Stateless: true})

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, "ok")
	})
	mux.Handle("/mcp", authWrap(pol, auditLog, h))

	log.Printf("wrtafterai-mcp %s listening on http://%s/mcp (LAN domain: http://%s:%s/mcp)",
		version, cfg.Listen, cfg.Domain, portOf(cfg.Listen))
	srv := &http.Server{Addr: cfg.Listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	return srv.ListenAndServe()
}

// authWrap Bearer token 校验 + 审计（工具级审计在 middleware 中按 JSON-RPC method 记录）。
func authWrap(pol *policy.Policy, a *audit.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := bearer(r)
		if key == "" {
			json401(w, "missing bearer token; get one on the router: wrtafterai-mctl token add")
			return
		}
		ip := strings.SplitN(r.RemoteAddr, ":", 2)[0]
		t, ok, locked := pol.Auth(ip, key)
		if locked {
			json401(w, "too many failures, locked 15min")
			return
		}
		if !ok {
			if a != nil {
				a.Log(audit.Entry{Token: "unknown", Tool: "AUTH", Level: "-", Allowed: false, Error: "bad token from " + ip})
			}
			json401(w, "invalid token")
			return
		}
		// token 身份透传给工具级 ACL 与审计 middleware
		r = r.WithContext(policy.WithToken(r.Context(), t))
		next.ServeHTTP(w, r)
	})
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
	}
	return ""
}

func json401(w http.ResponseWriter, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func portOf(listen string) string {
	if _, p, ok := strings.Cut(listen, ":"); ok {
		return p
	}
	return "8443"
}
