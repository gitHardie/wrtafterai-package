package policy

import "context"

type tokenContextKey struct{}

// WithToken 把认证后的 token 身份放进请求 context，供工具级权限拦截读取。
func WithToken(ctx context.Context, t *Token) context.Context {
	return context.WithValue(ctx, tokenContextKey{}, t)
}

// TokenFromContext 取出认证 token；HTTP 未认证或 stdio 注入失败时返回 false。
func TokenFromContext(ctx context.Context) (*Token, bool) {
	t, ok := ctx.Value(tokenContextKey{}).(*Token)
	return t, ok && t != nil
}
