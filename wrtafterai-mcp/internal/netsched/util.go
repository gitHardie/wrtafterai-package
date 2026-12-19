package netsched

import (
	"fmt"
	"strconv"
)

func fmtSscanf(s string, out *float64) (int, error) {
	return fmt.Sscanf(s, "%f", out)
}

func strconvFormatInt(n int64) string { return strconv.FormatInt(n, 10) }

func strconvFormatFloat(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }
