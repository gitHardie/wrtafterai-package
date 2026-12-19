package netsched

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

// flexInt 兼容 Mihomo 把端口写成字符串或数字两种版本。
type flexInt int64

func (f *flexInt) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `" `)
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		*f = 0 // 缺字段/异常值落空值，不 panic、不猜值
		return nil
	}
	*f = flexInt(n)
	return nil
}

// Connection 是 /connections 的单条活跃连接；字段存在性由 json.Unmarshal 天然保证。
type Connection struct {
	ID       string   `json:"id"`
	Start    string   `json:"start"`
	Upload   int64    `json:"upload"`
	Download int64    `json:"download"`
	Rule     string   `json:"rule"`
	RulePay  string   `json:"rulePayload"`
	Chains   []string `json:"chains"`
	Metadata struct {
		SourceIP   string  `json:"sourceIP"`
		SourcePort flexInt `json:"sourcePort"`
		Host       string  `json:"host"`
		DestIP     string  `json:"destinationIP"`
		DestPort   flexInt `json:"destinationPort"`
		Network    string  `json:"network"`
		Type       string  `json:"type"`
	} `json:"metadata"`
}

type connectionsResponse struct {
	Connections []Connection `json:"connections"`
}

// ClashClient 是 Mihomo RESTful API 的只读客户端。
// 方法与路径白名单硬编码，禁止从参数拼任意路径或发起写 HTTP 方法。
type ClashClient struct {
	base   string
	secret string
	http   *http.Client
}

func NewClashClient(c Config, secret string) *ClashClient {
	return &ClashClient{
		base:   c.APIBase(),
		secret: secret,
		http:   &http.Client{Timeout: c.APITimeout()},
	}
}

var allowedGET = map[string]bool{
	"/configs":     true,
	"/connections": true,
	"/traffic":     true,
	"/rules":       true,
	"/proxies":     true,
	"/dns/query":   true,
}

// Get 只走硬编码白名单的 GET；任何其它方法或路径在 client 层直接拒绝。
func (c *ClashClient) Get(ctx context.Context, path, query string, out any) error {
	if !allowedGET[path] {
		return fmt.Errorf("只读白名单拒绝路径：%s", path)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path+query, nil)
	if err != nil {
		return err
	}
	if req.Method != http.MethodGet {
		return errors.New("禁止非 GET 方法")
	}
	if c.secret != "" {
		req.Header.Set("Authorization", "Bearer "+c.secret)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (c *ClashClient) Connections(ctx context.Context) ([]Connection, error) {
	var r connectionsResponse
	if err := c.Get(ctx, "/connections", "", &r); err != nil {
		return nil, err
	}
	return r.Connections, nil
}

// DNSQuery 只用于按需补查；调用方必须标 host_src=dns_query（补查值，非当时实测）。
func (c *ClashClient) DNSQuery(ctx context.Context, name string) (string, error) {
	if name == "" || strings.ContainsAny(name, "&?/ ") {
		return "", errors.New("域名参数非法")
	}
	var r struct {
		Answer []struct {
			Name string `json:"name"`
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := c.Get(ctx, "/dns/query", "?name="+name, &r); err != nil {
		return "", err
	}
	for _, a := range r.Answer {
		if a.Data != "" {
			return a.Data, nil
		}
	}
	return "", nil
}
