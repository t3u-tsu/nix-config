package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

	opContinuation = 0x0
	opText         = 0x1
	opBinary       = 0x2
	opClose        = 0x8
	opPing         = 0x9
	opPong         = 0xA

	maxFramePayload   = 64 * 1024
	maxControlPayload = 125

	defaultDialTimeout  = 10 * time.Second
	defaultWriteTimeout = 10 * time.Second
)

var (
	errFrameTooLarge = errors.New("websocket frame exceeds 64 KiB limit")
	errProtocol      = errors.New("websocket protocol error")
)

type wsConn struct {
	conn    net.Conn
	br      *bufio.Reader
	readMu  sync.Mutex
	writeMu sync.Mutex
}

func computeAcceptKey(key string) string {
	sum := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func dialWebSocket(ctx context.Context, rawURL, token string, ipv4Only bool) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("parse websocket url: %w", err)
	}
	if u.Scheme != "ws" && u.Scheme != "wss" {
		return nil, fmt.Errorf("unsupported websocket scheme %q", u.Scheme)
	}

	port := u.Port()
	if port == "" {
		if u.Scheme == "wss" {
			port = "443"
		} else {
			port = "80"
		}
	}

	network := "tcp"
	if ipv4Only {
		network = "tcp4"
	}

	dialer := &net.Dialer{Timeout: defaultDialTimeout}
	conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(u.Hostname(), port))
	if err != nil {
		return nil, err
	}

	if u.Scheme == "wss" {
		tlsConn := tls.Client(conn, &tls.Config{
			ServerName: u.Hostname(),
			MinVersion: tls.VersionTLS12,
		})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("tls handshake: %w", err)
		}
		conn = tlsConn
	}

	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(defaultDialTimeout)
	}
	if err := conn.SetDeadline(deadline); err != nil {
		_ = conn.Close()
		return nil, err
	}

	br, err := performUpgrade(conn, u, token)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	if err := conn.SetDeadline(time.Time{}); err != nil {
		_ = conn.Close()
		return nil, err
	}

	return &wsConn{conn: conn, br: br}, nil
}

func performUpgrade(conn net.Conn, u *url.URL, token string) (*bufio.Reader, error) {
	var rawKey [16]byte
	if _, err := io.ReadFull(rand.Reader, rawKey[:]); err != nil {
		return nil, fmt.Errorf("generate websocket key: %w", err)
	}
	clientKey := base64.StdEncoding.EncodeToString(rawKey[:])

	var reqBuf strings.Builder
	fmt.Fprintf(&reqBuf, "GET %s HTTP/1.1\r\n", u.RequestURI())
	fmt.Fprintf(&reqBuf, "Host: %s\r\n", u.Host)
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&reqBuf, "Sec-WebSocket-Key: %s\r\n", clientKey)
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n")
	if token != "" {
		fmt.Fprintf(&reqBuf, "Authorization: Bearer %s\r\n", token)
	}
	reqBuf.WriteString("\r\n")

	if _, err := io.WriteString(conn, reqBuf.String()); err != nil {
		return nil, fmt.Errorf("write upgrade request: %w", err)
	}

	// Keep the bufio.Reader so frames bundled in the same TCP segment as the
	// HTTP 101 response are preserved for subsequent reads.
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		return nil, fmt.Errorf("read upgrade response: %w", err)
	}
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		return nil, fmt.Errorf("unexpected upgrade status: %d", resp.StatusCode)
	}
	if !strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") {
		return nil, fmt.Errorf("%w: missing Upgrade: websocket header", errProtocol)
	}
	if !headerContainsToken(resp.Header.Get("Connection"), "upgrade") {
		return nil, fmt.Errorf("%w: missing Connection: Upgrade header", errProtocol)
	}
	if resp.Header.Get("Sec-WebSocket-Accept") != computeAcceptKey(clientKey) {
		return nil, fmt.Errorf("%w: invalid Sec-WebSocket-Accept", errProtocol)
	}

	return br, nil
}

func headerContainsToken(headerVal, token string) bool {
	for part := range strings.SplitSeq(headerVal, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

func (c *wsConn) SetReadDeadline(t time.Time) error {
	return c.conn.SetReadDeadline(t)
}

func (c *wsConn) Close() error {
	return c.conn.Close()
}

func (c *wsConn) WriteText(payload []byte) error {
	return c.writeFrame(opText, payload)
}

func (c *wsConn) WritePing(payload []byte) error {
	return c.writeFrame(opPing, payload)
}

func (c *wsConn) WritePong(payload []byte) error {
	return c.writeFrame(opPong, payload)
}

func (c *wsConn) WriteClose(code uint16, reason string) error {
	if len(reason) > maxControlPayload-2 {
		reason = reason[:maxControlPayload-2]
	}
	payload := make([]byte, 2+len(reason))
	binary.BigEndian.PutUint16(payload[:2], code)
	copy(payload[2:], reason)
	return c.writeFrame(opClose, payload)
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	if len(payload) > maxFramePayload {
		return errFrameTooLarge
	}
	if opcode >= 0x8 && len(payload) > maxControlPayload {
		return fmt.Errorf("%w: control frame payload too large", errProtocol)
	}

	var maskKey [4]byte
	if _, err := io.ReadFull(rand.Reader, maskKey[:]); err != nil {
		return err
	}

	frame := make([]byte, 0, 14+len(payload))
	frame = append(frame, 0x80|opcode)

	n := len(payload)
	switch {
	case n < 126:
		frame = append(frame, 0x80|byte(n))
	case n <= 65535:
		frame = append(frame, 0x80|126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		frame = append(frame, 0x80|127)
		frame = append(frame, ext[:]...)
	}

	frame = append(frame, maskKey[:]...)
	offset := len(frame)
	frame = append(frame, payload...)
	for i := range payload {
		frame[offset+i] ^= maskKey[i&3]
	}

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if err := c.conn.SetWriteDeadline(time.Now().Add(defaultWriteTimeout)); err != nil {
		return err
	}
	_, err := c.conn.Write(frame)
	return err
}

func (c *wsConn) ReadMessage() (byte, []byte, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()

	var msgOp byte
	var msgBuf []byte

	for {
		fin, opcode, payload, err := c.readFrameLocked()
		if err != nil {
			return 0, nil, err
		}

		switch opcode {
		case opPing:
			_ = c.WritePong(payload)
			continue
		case opPong:
			continue
		case opClose:
			return opClose, payload, io.EOF
		case opText, opBinary:
			if msgOp != 0 {
				return 0, nil, fmt.Errorf("%w: unexpected data frame mid-message", errProtocol)
			}
			if fin {
				return opcode, payload, nil
			}
			msgOp = opcode
			msgBuf = append(msgBuf, payload...)
		case opContinuation:
			if msgOp == 0 {
				return 0, nil, fmt.Errorf("%w: unexpected continuation frame", errProtocol)
			}
			if len(msgBuf)+len(payload) > maxFramePayload {
				return 0, nil, errFrameTooLarge
			}
			msgBuf = append(msgBuf, payload...)
			if fin {
				return msgOp, msgBuf, nil
			}
		default:
			return 0, nil, fmt.Errorf("%w: unsupported opcode 0x%x", errProtocol, opcode)
		}
	}
}

func (c *wsConn) readFrameLocked() (bool, byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return false, 0, nil, err
	}

	fin := hdr[0]&0x80 != 0
	if hdr[0]&0x70 != 0 {
		return false, 0, nil, fmt.Errorf("%w: non-zero RSV bits", errProtocol)
	}
	opcode := hdr[0] & 0x0F

	// RFC 6455 §5.1 forbids masked server-to-client frames.
	if hdr[1]&0x80 != 0 {
		return false, 0, nil, fmt.Errorf("%w: server frame must not be masked", errProtocol)
	}

	var length uint64
	switch code := hdr[1] & 0x7F; {
	case code < 126:
		length = uint64(code)
	case code == 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	default:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
		if length&(1<<63) != 0 {
			return false, 0, nil, fmt.Errorf("%w: invalid 64-bit length", errProtocol)
		}
	}

	if opcode >= 0x8 && (!fin || length > maxControlPayload) {
		return false, 0, nil, fmt.Errorf("%w: invalid control frame", errProtocol)
	}
	if length > maxFramePayload {
		return false, 0, nil, errFrameTooLarge
	}

	payload := make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	return fin, opcode, payload, nil
}
