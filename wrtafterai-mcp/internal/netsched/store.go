package netsched

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Store 负责按天分片的 JSONL 写入、配额裁剪与保留期清理；
// 分区未 ready 时只写内存环形，绝不写 overlay。
type Store struct {
	mu       sync.Mutex
	root     string
	events   string
	mem      []ConnEvent
	memLimit int
	lastTrim time.Time
}

const memEventLimit = 60000 // 约 24h 等价容量，内存上限 64MB 以内

func NewStore(partReady bool) *Store {
	s := &Store{memLimit: memEventLimit}
	if partReady {
		s.root = DataRoot
		s.events = filepath.Join(DataRoot, "events")
		_ = os.MkdirAll(s.events, 0700)
	}
	return s
}

func (s *Store) Disk() bool { return s.root != "" }

func (s *Store) dayFile(ts int64) string {
	return filepath.Join(s.events, time.Unix(ts, 0).Format("2006-01-02")+".jsonl")
}

// Append 把事件写入当天分片或内存环形。
func (s *Store) Append(ev []ConnEvent) error {
	if len(ev) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.Disk() {
		s.mem = append(s.mem, ev...)
		if len(s.mem) > s.memLimit {
			s.mem = append([]ConnEvent(nil), s.mem[len(s.mem)-s.memLimit:]...)
		}
		return nil
	}
	f, err := os.OpenFile(s.dayFile(time.Now().Unix()), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	w := bufio.NewWriter(f)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	for i := range ev {
		if err := enc.Encode(ev[i]); err != nil {
			return err
		}
	}
	return w.Flush()
}

// Shards 返回按名字排序的当天分片文件。
func (s *Store) Shards() ([]string, error) {
	if !s.Disk() {
		return nil, nil
	}
	ents, err := os.ReadDir(s.events)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	out := []string{}
	for _, e := range ents {
		if !e.IsDir() && filepath.Ext(e.Name()) == ".jsonl" {
			out = append(out, filepath.Join(s.events, e.Name()))
		}
	}
	sort.Strings(out)
	return out, nil
}

// Read 线性扫描分片（或内存环形），只保留 [since, until] 区间。
func (s *Store) Read(since, until int64) ([]ConnEvent, error) {
	s.mu.Lock()
	if !s.Disk() {
		out := make([]ConnEvent, 0, len(s.mem))
		for _, e := range s.mem {
			if (since == 0 || e.Ts >= since) && (until == 0 || e.Ts <= until) {
				out = append(out, e)
			}
		}
		s.mu.Unlock()
		return out, nil
	}
	s.mu.Unlock()
	files, err := s.Shards()
	if err != nil {
		return nil, err
	}
	out := []ConnEvent{}
	for _, f := range files {
		fh, err := os.Open(f)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(fh)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			var e ConnEvent
			if json.Unmarshal(sc.Bytes(), &e) != nil {
				continue
			}
			if (since == 0 || e.Ts >= since) && (until == 0 || e.Ts <= until) {
				out = append(out, e)
			}
		}
		_ = fh.Close()
	}
	return out, nil
}

// EnforceQuota 返回 (接近配额, 已裁剪条数, error)。
// 80% 起告警（由 collector 降频），100% 删最老分片并在 status 提示「日志已被裁剪」。
func (s *Store) EnforceQuota(quotaMB int) (bool, int, error) {
	if !s.Disk() {
		return false, 0, nil
	}
	if time.Since(s.lastTrim) < 60*time.Second {
		return false, 0, nil
	}
	s.lastTrim = time.Now()
	files, err := s.Shards()
	if err != nil {
		return false, 0, err
	}
	limit := int64(quotaMB) * 1024 * 1024
	var total int64
	for _, f := range files {
		if st, err := os.Stat(f); err == nil {
			total += st.Size()
		}
	}
	near := total >= limit*8/10
	trimmed := 0
	for total >= limit && len(files) > 1 {
		if err := os.Remove(files[0]); err != nil {
			return near, trimmed, err
		}
		total -= fileSize(files[0])
		files = files[1:]
		trimmed++
	}
	return near, trimmed, nil
}

func fileSize(p string) int64 {
	if st, err := os.Stat(p); err == nil {
		return st.Size()
	}
	return 0
}

// Cleanup 按保留期删除过期分片（按文件名日期，不解析内容）。
func (s *Store) Cleanup(keepHours int) error {
	if !s.Disk() {
		return nil
	}
	files, err := s.Shards()
	if err != nil {
		return err
	}
	cutoff := time.Now().Add(-time.Duration(keepHours) * time.Hour).Format("2006-01-02")
	for _, f := range files {
		if filepath.Base(f) < cutoff+".jsonl" {
			if err := os.Remove(f); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}

// WriteMeta 记录保留期、最后采集时间、分片数与事件计数。
func (s *Store) WriteMeta(keepHours, freq int, events int) error {
	if !s.Disk() {
		return nil
	}
	files, _ := s.Shards()
	m := map[string]any{
		"keep_hours": keepHours, "freq": freq, "shards": len(files),
		"events": events, "last_collect": time.Now().Unix(),
		"disk": s.Disk(), "version": Version,
	}
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(s.root, "meta.json"), append(b, '\n'), 0600)
}

func (s *Store) String() string {
	if !s.Disk() {
		return "memory_ring"
	}
	return fmt.Sprintf("disk:%s", s.root)
}

// ---- 共享存储：collector 写入，query/flow/diagnose 读取同一份 ----

var (
	sharedMu    sync.RWMutex
	sharedStore *Store
)

func setSharedStore(s *Store) {
	sharedMu.Lock()
	defer sharedMu.Unlock()
	sharedStore = s
}

// SharedStore 返回 collector 正在使用的 store；collector 未启动时按分区状态新建一个只读视图。
func SharedStore(partReady bool) *Store {
	sharedMu.RLock()
	s := sharedStore
	sharedMu.RUnlock()
	if s == nil {
		return NewStore(partReady)
	}
	return s
}
