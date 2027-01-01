package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const (
	stableConnThreshold = 30 * time.Second
	closeNormalClosure  = 1000
)

var (
	errPongTimeout = errors.New("pong timeout")
	backoffSteps   = []time.Duration{
		1 * time.Second,
		2 * time.Second,
		5 * time.Second,
		10 * time.Second,
	}
)

type agentConfig struct {
	wsURL        string
	role         string
	token        string
	pingInterval time.Duration
	pongTimeout  time.Duration
	ipv4Only     bool
}

type incomingMessage struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

type sysResponse struct {
	Type    string      `json:"type"`
	ID      string      `json:"id"`
	Metrics hostMetrics `json:"metrics"`
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)

	urlFlag := flag.String("url", os.Getenv("AGENT_WS_URL"), "WebSocket endpoint URL (default from AGENT_WS_URL)")
	roleFlag := flag.String("role", os.Getenv("AGENT_ROLE"), "Agent role: sbc or gcp (default from AGENT_ROLE)")
	tokenEnvFlag := flag.String("token-env", "", "Environment variable name containing the Bearer token")
	pingIntervalFlag := flag.Duration("ping-interval", 30*time.Second, "Interval between text ping messages")
	pongTimeoutFlag := flag.Duration("pong-timeout", 10*time.Second, "Maximum wait for text pong reply")
	ipv4Flag := flag.Bool("ipv4", false, "Force IPv4 dialing (default true for sbc, false for gcp)")
	flag.Parse()

	if *urlFlag == "" {
		log.Fatal("missing required -url flag or AGENT_WS_URL environment variable")
	}
	if *roleFlag != "sbc" && *roleFlag != "gcp" {
		log.Fatalf("invalid -role %q: must be sbc or gcp", *roleFlag)
	}
	if *pingIntervalFlag <= 0 || *pongTimeoutFlag <= 0 {
		log.Fatal("-ping-interval and -pong-timeout must be positive durations")
	}

	var token string
	if *tokenEnvFlag != "" {
		token = strings.TrimSpace(os.Getenv(*tokenEnvFlag))
		if token == "" {
			log.Fatalf("token environment variable %s is empty", *tokenEnvFlag)
		}
	}

	ipv4Explicit := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "ipv4" {
			ipv4Explicit = true
		}
	})
	ipv4Only := *ipv4Flag
	if !ipv4Explicit {
		ipv4Only = *roleFlag == "sbc"
	}

	cfg := agentConfig{
		wsURL:        *urlFlag,
		role:         *roleFlag,
		token:        token,
		pingInterval: *pingIntervalFlag,
		pongTimeout:  *pongTimeoutFlag,
		ipv4Only:     ipv4Only,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	runLoop(ctx, cfg)
}

func runLoop(ctx context.Context, cfg agentConfig) {
	backoffIdx := 0

	for {
		if ctx.Err() != nil {
			return
		}

		conn, err := dialWebSocket(ctx, cfg.wsURL, cfg.token, cfg.ipv4Only)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			delay := backoffSteps[backoffIdx]
			log.Printf("connect failed (role=%s, ipv4=%t): %v; retrying in %s", cfg.role, cfg.ipv4Only, err, delay)
			if backoffIdx < len(backoffSteps)-1 {
				backoffIdx++
			}
			if !sleepContext(ctx, delay) {
				return
			}
			continue
		}

		connectedAt := time.Now()
		log.Printf("connected (role=%s, ipv4=%t)", cfg.role, cfg.ipv4Only)

		sessionErr := runSession(ctx, conn, cfg, collectMetrics)
		if ctx.Err() != nil {
			log.Printf("shutdown complete (role=%s)", cfg.role)
			return
		}

		uptime := time.Since(connectedAt)
		if uptime > stableConnThreshold {
			backoffIdx = 0
		}

		if errors.Is(sessionErr, errPongTimeout) {
			log.Printf("disconnected: %v; reconnecting immediately", sessionErr)
			continue
		}

		delay := backoffSteps[backoffIdx]
		log.Printf("disconnected: %v; reconnecting in %s", sessionErr, delay)
		if backoffIdx < len(backoffSteps)-1 {
			backoffIdx++
		}
		if !sleepContext(ctx, delay) {
			return
		}
	}
}

func runSession(ctx context.Context, conn *wsConn, cfg agentConfig, metricsFn func(string) hostMetrics) error {
	defer conn.Close()

	type readResult struct {
		opcode  byte
		payload []byte
		err     error
	}

	readCh := make(chan readResult, 1)
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			op, payload, err := conn.ReadMessage()
			select {
			case readCh <- readResult{opcode: op, payload: payload, err: err}:
			case <-done:
				return
			}
			if err != nil {
				return
			}
		}
	}()

	pingTicker := time.NewTicker(cfg.pingInterval)
	defer pingTicker.Stop()

	var pongTimer *time.Timer
	var pongCh <-chan time.Time
	stopPongTimer := func() {
		if pongTimer == nil {
			return
		}
		if !pongTimer.Stop() {
			select {
			case <-pongTimer.C:
			default:
			}
		}
		pongTimer = nil
		pongCh = nil
	}
	defer stopPongTimer()

	for {
		select {
		case <-ctx.Done():
			_ = conn.WriteClose(closeNormalClosure, "shutdown")
			return nil

		case <-pingTicker.C:
			if err := conn.WriteText([]byte("ping")); err != nil {
				return fmt.Errorf("send ping: %w", err)
			}
			if pongTimer == nil {
				pongTimer = time.NewTimer(cfg.pongTimeout)
				pongCh = pongTimer.C
			}

		case <-pongCh:
			return errPongTimeout

		case res := <-readCh:
			if res.err != nil {
				if errors.Is(res.err, io.EOF) {
					return io.EOF
				}
				return fmt.Errorf("read message: %w", res.err)
			}
			if res.opcode != opText {
				continue
			}

			if string(res.payload) == "pong" {
				stopPongTimer()
				continue
			}

			var msg incomingMessage
			if err := json.Unmarshal(res.payload, &msg); err != nil {
				continue
			}
			if msg.Type == "sys_req" {
				go sendMetricsReply(conn, cfg.role, msg.ID, metricsFn)
			}
		}
	}
}

func sendMetricsReply(conn *wsConn, role, reqID string, metricsFn func(string) hostMetrics) {
	reply := sysResponse{
		Type:    "sys_res",
		ID:      reqID,
		Metrics: metricsFn(role),
	}
	body, err := json.Marshal(reply)
	if err != nil {
		log.Printf("marshal sys_res failed: %v", err)
		return
	}
	if err := conn.WriteText(body); err != nil {
		log.Printf("send sys_res failed: %v", err)
	}
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
