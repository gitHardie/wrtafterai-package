package tools

import (
	"sync"
	"time"
)

// dockerWatchdog：部署事务的兜底看门狗。
// 每次 RegisterAll 只启动一次；目录不存在时直接跳过，单测环境无副作用。
var dockerWatchdogOnce sync.Once

func startDockerWatchdog() {
	dockerWatchdogOnce.Do(func() {
		go func() {
			ticker := time.NewTicker(60 * time.Second)
			defer ticker.Stop()
			for range ticker.C {
				watchdogDockerApps()
			}
		}()
	})
}
