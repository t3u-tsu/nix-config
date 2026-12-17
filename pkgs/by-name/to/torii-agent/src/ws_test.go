package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

type testWSServer struct {
	ln     net.Listener
	accept func(conn net.Conn, br *bufio.Reader, req *http.Request)
}

func startTestWSServer(t *testing.T, handler func(conn net.Conn, br *bufio.Reader, req *http.Request)) *testWSServer {
	t.Helper()

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	s := &testWSServer{ln: ln, accept: handler}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serveConn(conn)
		}
	}()

	t.Cleanup(func() {
		_ = ln.Close()
	})
	return s
}

func (s *testWSServer) url(path string) string {
	return fmt.Sprintf("ws://%s%s", s.ln.Addr().String(), path)
}

func (s *testWSServer) serveConn(conn net.Conn) {
	defer conn.Close()

	br := bufio.NewReader(conn)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}

	key := req.Header.Get("Sec-WebSocket-Key")
	acceptKey := computeAcceptKey(key)
	resp := fmt.Sprintf(
		"HTTP/1.1 101 Switching Protocols\r\n"+
			"Upgrade: websocket\r\n"+
			"Connection: Upgrade\r\n"+
			"Sec-WebSocket-Accept: %s\r\n\r\n",
		acceptKey,
	)
	if _, err := io.WriteString(conn, resp); err != nil {
		return
	}

	s.accept(conn, br, req)
}

func readClientFrame(r io.Reader) (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0F
	masked := hdr[1]&0x80 != 0
	if !masked {
		return 0, nil, errors.New("client frame was not masked")
	}

	var length uint64
	switch code := hdr[1] & 0x7F; {
	case code < 126:
		length = uint64(code)
	case code == 126:
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	default:
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}

	var maskKey [4]byte
	if _, err := io.ReadFull(r, maskKey[:]); err != nil {
		return 0, nil, err
	}

	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	for i := range payload {
		payload[i] ^= maskKey[i&3]
	}
	return opcode, payload, nil
}

func writeServerFrame(w io.Writer, opcode byte, payload []byte) error {
	return writeServerFrameWithDeclaredLen(w, opcode, uint64(len(payload)), payload)
}

func writeServerFrameWithDeclaredLen(w io.Writer, opcode byte, declaredLen uint64, payload []byte) error {
	buf := make([]byte, 0, 10+len(payload))
	buf = append(buf, 0x80|opcode)
	switch {
	case declaredLen < 126:
		buf = append(buf, byte(declaredLen))
	case declaredLen <= 65535:
		buf = append(buf, 126, byte(declaredLen>>8), byte(declaredLen))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], declaredLen)
		buf = append(buf, 127)
		buf = append(buf, ext[:]...)
	}
	buf = append(buf, payload...)
	_, err := w.Write(buf)
	return err
}

func TestHandshakeAndAuthorizationHeader(t *testing.T) {
	authCh := make(chan string, 1)
	pathCh := make(chan string, 1)

	srv := startTestWSServer(t, func(conn net.Conn, br *bufio.Reader, req *http.Request) {
		authCh <- req.Header.Get("Authorization")
		pathCh <- req.URL.RequestURI()
		_, _, _ = readClientFrame(br)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	conn, err := dialWebSocket(ctx, srv.url("/torii-chan/ws?role=sbc"), "secret-token-123", true)
	if err != nil {
		t.Fatalf("dialWebSocket failed: %v", err)
	}
	defer conn.Close()

	if got := <-authCh; got != "Bearer secret-token-123" {
		t.Fatalf("Authorization header = %q, want %q", got, "Bearer secret-token-123")
	}
	if got := <-pathCh; got != "/torii-chan/ws?role=sbc" {
		t.Fatalf("RequestURI = %q, want %q", got, "/torii-chan/ws?role=sbc")
	}
}

func TestPingPongRoundtrip(t *testing.T) {
	pingCountCh := make(chan int, 1)

	srv := startTestWSServer(t, func(conn net.Conn, br *bufio.Reader, _ *http.Request) {
		pings := 0
		for {
			op, payload, err := readClientFrame(br)
			if err != nil {
				pingCountCh <- pings
				return
			}
			if op == opClose {
				pingCountCh <- pings
				return
			}
			if op == opText && string(payload) == "ping" {
				pings++
				if err := writeServerFrame(conn, opText, []byte("pong")); err != nil {
					pingCountCh <- pings
					return
				}
			}
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	conn, err := dialWebSocket(ctx, srv.url("/ws"), "", true)
	if err != nil {
		t.Fatalf("dialWebSocket failed: %v", err)
	}

	sessionCtx, sessionCancel := context.WithTimeout(ctx, 180*time.Millisecond)
	defer sessionCancel()

	cfg := agentConfig{
		role:         "sbc",
		pingInterval: 50 * time.Millisecond,
		pongTimeout:  100 * time.Millisecond,
	}
	if err := runSession(sessionCtx, conn, cfg, collectMetrics); err != nil {
		t.Fatalf("runSession returned error: %v", err)
	}

	pings := <-pingCountCh
	if pings < 2 {
		t.Fatalf("expected at least 2 pings, got %d", pings)
	}
}

func TestPongTimeoutDisconnects(t *testing.T) {
	srv := startTestWSServer(t, func(conn net.Conn, br *bufio.Reader, _ *http.Request) {
		for {
			if _, _, err := readClientFrame(br); err != nil {
				return
			}
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	conn, err := dialWebSocket(ctx, srv.url("/ws"), "", true)
	if err != nil {
		t.Fatalf("dialWebSocket failed: %v", err)
	}

	cfg := agentConfig{
		role:         "gcp",
		pingInterval: 30 * time.Millisecond,
		pongTimeout:  60 * time.Millisecond,
	}
	err = runSession(ctx, conn, cfg, collectMetrics)
	if !errors.Is(err, errPongTimeout) {
		t.Fatalf("runSession err = %v, want %v", err, errPongTimeout)
	}
}

func TestSysReqSysResRoundtrip(t *testing.T) {
	resCh := make(chan sysResponse, 1)
	errCh := make(chan error, 1)

	srv := startTestWSServer(t, func(conn net.Conn, br *bufio.Reader, _ *http.Request) {
		req := `{"type":"sys_req","id":"req-42"}`
		if err := writeServerFrame(conn, opText, []byte(req)); err != nil {
			errCh <- err
			return
		}

		op, payload, err := readClientFrame(br)
		if err != nil {
			errCh <- err
			return
		}
		if op != opText {
			errCh <- fmt.Errorf("expected text opcode, got 0x%x", op)
			return
		}

		var res sysResponse
		if err := json.Unmarshal(payload, &res); err != nil {
			errCh <- err
			return
		}
		resCh <- res
		_, _, _ = readClientFrame(br)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	conn, err := dialWebSocket(ctx, srv.url("/ws"), "tok", true)
	if err != nil {
		t.Fatalf("dialWebSocket failed: %v", err)
	}

	sessionCtx, sessionCancel := context.WithCancel(ctx)
	defer sessionCancel()

	temp := 47.5
	fakeMetrics := func(role string) hostMetrics {
		return hostMetrics{
			Host:        role,
			UptimeSec:   12345,
			Load:        [3]float64{0.12, 0.34, 0.56},
			MemTotalMb:  1024,
			MemAvailMb:  512,
			DiskUsedPct: 42.3,
			CPUTempC:    &temp,
			Services: map[string]string{
				"nebula":      "active",
				"cloudflared": "active",
			},
		}
	}

	done := make(chan error, 1)
	go func() {
		cfg := agentConfig{
			role:         "sbc",
			pingInterval: 10 * time.Second,
			pongTimeout:  5 * time.Second,
		}
		done <- runSession(sessionCtx, conn, cfg, fakeMetrics)
	}()

	select {
	case err := <-errCh:
		t.Fatalf("server error: %v", err)
	case res := <-resCh:
		if res.Type != "sys_res" {
			t.Fatalf("res.Type = %q, want sys_res", res.Type)
		}
		if res.ID != "req-42" {
			t.Fatalf("res.ID = %q, want req-42", res.ID)
		}
		if res.Metrics.Host != "sbc" || res.Metrics.UptimeSec != 12345 {
			t.Fatalf("unexpected metrics: %+v", res.Metrics)
		}
		if res.Metrics.CPUTempC == nil || *res.Metrics.CPUTempC != 47.5 {
			t.Fatalf("unexpected cpuTempC: %v", res.Metrics.CPUTempC)
		}
		if res.Metrics.Services["nebula"] != "active" || res.Metrics.Services["cloudflared"] != "active" {
			t.Fatalf("unexpected services: %+v", res.Metrics.Services)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for sys_res")
	}

	sessionCancel()
	if err := <-done; err != nil {
		t.Fatalf("runSession shutdown error: %v", err)
	}
}

func TestOversizedFrameRejected(t *testing.T) {
	srv := startTestWSServer(t, func(conn net.Conn, _ *bufio.Reader, _ *http.Request) {
		_ = writeServerFrameWithDeclaredLen(conn, opText, maxFramePayload+1, nil)
		time.Sleep(100 * time.Millisecond)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	conn, err := dialWebSocket(ctx, srv.url("/ws"), "", true)
	if err != nil {
		t.Fatalf("dialWebSocket failed: %v", err)
	}
	defer conn.Close()

	_, _, err = conn.ReadMessage()
	if !errors.Is(err, errFrameTooLarge) {
		t.Fatalf("ReadMessage err = %v, want %v", err, errFrameTooLarge)
	}
}

func TestCollectMetricsLive(t *testing.T) {
	m := collectMetrics("sbc")
	if m.Host != "sbc" {
		t.Fatalf("host = %q, want sbc", m.Host)
	}
	if m.UptimeSec <= 0 {
		t.Fatalf("uptimeSec = %d, want > 0", m.UptimeSec)
	}
	if m.MemTotalMb <= 0 {
		t.Fatalf("memTotalMb = %d, want > 0", m.MemTotalMb)
	}
	for _, svc := range []string{"nebula", "cloudflared"} {
		if strings.TrimSpace(m.Services[svc]) == "" {
			t.Fatalf("service %s state is empty", svc)
		}
	}
}
