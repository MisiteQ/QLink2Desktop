package gateway

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func shortSocketDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "b")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func unixClient(socket string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", socket)
			},
		},
	}
}

func TestBridgeProxiesAndStripsPrefix(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = fmt.Fprintf(w, "path=%s host=%s proto=%s",
			r.URL.Path, r.Host, r.Header.Get("X-Forwarded-Proto"))
	}))
	defer backend.Close()
	u, _ := url.Parse(backend.URL)
	port, _ := strconv.Atoi(u.Port())

	dir := shortSocketDir(t)
	sock := filepath.Join(dir, "app.sock")
	bm := NewBridgeManager(nil)
	defer bm.StopAll()

	spec := BridgeSpec{
		ID:         "link-1",
		AppName:    "qlink2d.demo-1",
		Prefix:     "/app/qlink2d.demo-1",
		SocketPath: sock,
		TargetPort: port,
	}
	if err := bm.Ensure(spec); err != nil {
		t.Fatalf("Ensure 失败: %v", err)
	}
	if !IsSocket(sock) {
		t.Fatal("套接字文件未创建")
	}

	client := unixClient(sock)
	// 带前缀与不带前缀（网关不同版本可能剥或不剥）都应走到同一个业务路径。
	for _, p := range []string{"/app/qlink2d.demo-1/hello?x=1", "/hello?x=1"} {
		req, err := http.NewRequest(http.MethodGet, "http://nas.local:5666"+p, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = "nas.local:5666"
		req.Header.Set("X-Forwarded-Proto", "https")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("请求 %s 失败: %v", p, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		got := string(body)
		if !strings.Contains(got, "path=/hello") {
			t.Errorf("请求 %s 应剥掉前缀，实际 %s", p, got)
		}
		if !strings.Contains(got, "proto=https") {
			t.Errorf("应透传 X-Forwarded-Proto，实际 %s", got)
		}
	}

	// 套接字文件被外部删掉（例如子应用升级重建 target 目录）后，Ensure 应重建。
	if err := os.Remove(sock); err != nil {
		t.Fatal(err)
	}
	if err := bm.Ensure(spec); err != nil {
		t.Fatalf("重建 Ensure 失败: %v", err)
	}
	if !IsSocket(sock) {
		t.Fatal("套接字文件未被重建")
	}

	bm.Stop("link-1")
	if IsSocket(sock) {
		t.Fatal("Stop 后套接字文件未清理")
	}
}

func TestBridgeEnsureIdempotent(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer backend.Close()
	u, _ := url.Parse(backend.URL)
	port, _ := strconv.Atoi(u.Port())

	bm := NewBridgeManager(nil)
	defer bm.StopAll()
	sock := filepath.Join(shortSocketDir(t), "app.sock")
	spec := BridgeSpec{ID: "l", AppName: "qlink2d.x-1", Prefix: "/app/qlink2d.x-1", SocketPath: sock, TargetPort: port}
	if err := bm.Ensure(spec); err != nil {
		t.Fatal(err)
	}
	first := bm.SocketPath("l")
	if err := bm.Ensure(spec); err != nil {
		t.Fatal(err)
	}
	if bm.SocketPath("l") != first {
		t.Fatal("配置未变时不应重建")
	}
}
