package main

import (
	"bufio"
	"context"
	"errors"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const systemctlTimeout = 1500 * time.Millisecond

type hostMetrics struct {
	Host        string            `json:"host"`
	UptimeSec   int64             `json:"uptimeSec"`
	Load        [3]float64        `json:"load"`
	MemTotalMb  int64             `json:"memTotalMb"`
	MemAvailMb  int64             `json:"memAvailMb"`
	DiskUsedPct float64           `json:"diskUsedPct"`
	CPUTempC    *float64          `json:"cpuTempC"`
	Services    map[string]string `json:"services"`
}

func collectMetrics(role string) hostMetrics {
	memTotalMb, memAvailMb := readMemInfoMb("/proc/meminfo")
	return hostMetrics{
		Host:        role,
		UptimeSec:   readUptimeSec("/proc/uptime"),
		Load:        readLoadAvg("/proc/loadavg"),
		MemTotalMb:  memTotalMb,
		MemAvailMb:  memAvailMb,
		DiskUsedPct: readDiskUsedPct("/"),
		CPUTempC:    readCPUTempC("/sys/class/thermal/thermal_zone0/temp"),
		Services: readServiceStates(map[string]string{
			"nebula":      "nebula@nebula0.service",
			"cloudflared": "cloudflared-emergency-ssh.service",
		}),
	}
}

func readUptimeSec(path string) int64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || v < 0 {
		return 0
	}
	return int64(v)
}

func readLoadAvg(path string) [3]float64 {
	var load [3]float64
	data, err := os.ReadFile(path)
	if err != nil {
		return load
	}
	fields := strings.Fields(string(data))
	if len(fields) < 3 {
		return load
	}
	for i := range 3 {
		v, err := strconv.ParseFloat(fields[i], 64)
		if err == nil {
			load[i] = v
		}
	}
	return load
}

func readMemInfoMb(path string) (int64, int64) {
	f, err := os.Open(path)
	if err != nil {
		return 0, 0
	}
	defer f.Close()

	var totalKb, availKb int64
	var gotTotal, gotAvail bool
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case strings.HasPrefix(line, "MemTotal:"):
			totalKb = parseMemInfoKb(line)
			gotTotal = true
		case strings.HasPrefix(line, "MemAvailable:"):
			availKb = parseMemInfoKb(line)
			gotAvail = true
		}
		if gotTotal && gotAvail {
			break
		}
	}
	return totalKb / 1024, availKb / 1024
}

func parseMemInfoKb(line string) int64 {
	fields := strings.Fields(line)
	if len(fields) < 2 {
		return 0
	}
	v, err := strconv.ParseInt(fields[1], 10, 64)
	if err != nil || v < 0 {
		return 0
	}
	return v
}

func readDiskUsedPct(path string) float64 {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil || stat.Blocks == 0 || stat.Bfree > stat.Blocks {
		return 0
	}
	used := float64(stat.Blocks - stat.Bfree)
	pct := (used / float64(stat.Blocks)) * 100
	return math.Round(pct*10) / 10
}

func readCPUTempC(path string) *float64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	milliC, err := strconv.ParseFloat(strings.TrimSpace(string(data)), 64)
	if err != nil {
		return nil
	}
	tempC := math.Round((milliC/1000.0)*10) / 10
	return &tempC
}

func readServiceStates(units map[string]string) map[string]string {
	states := make(map[string]string, len(units))
	var mu sync.Mutex
	var wg sync.WaitGroup

	for name, unit := range units {
		wg.Add(1)
		go func(k, u string) {
			defer wg.Done()
			state := querySystemctlActive(u)
			mu.Lock()
			states[k] = state
			mu.Unlock()
		}(name, unit)
	}
	wg.Wait()
	return states
}

func querySystemctlActive(unit string) string {
	ctx, cancel := context.WithTimeout(context.Background(), systemctlTimeout)
	defer cancel()

	out, err := exec.CommandContext(ctx, "systemctl", "is-active", unit).Output()
	state := strings.TrimSpace(string(out))
	if err == nil {
		if state == "" {
			return "unknown"
		}
		return state
	}

	// systemctl is-active exits non-zero for inactive/failed units while still
	// printing the state name to stdout.
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && state != "" && ctx.Err() == nil {
		return state
	}
	return "unknown"
}
