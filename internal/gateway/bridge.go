package gateway

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"
)

// BridgeSpec 描述一条「统一网关套接字 → 本机代理端口」的桥接。
//
// 子应用的 ui/config 声明 gatewayPrefix + gatewaySocket 后，fnOS 网关会把
// gatewayPrefix 下的请求送进 gatewaySocket。QLink2Desktop 主进程在该套接字
// 上监听，把请求剥掉前缀后转给该链接已有的 loopback 反向代理端口，
// 这样 TLS 跳过、SSH 隧道、CORS、自签证书等能力全部复用，不需要实现两套代理。
type BridgeSpec struct {
	// ID 是链接 ID，用于幂等管理与停止。
	ID string
	// AppName 是子应用包名（用于剥离 /app/<appname> 前缀）。
	AppName string
	// Prefix 是统一网关路径前缀，如 /app/qlink2d.xxx，必须与 ui/config 一致。
	Prefix string
	// SocketPath 是 Unix 套接字文件路径（子应用 target 目录下）。
	SocketPath string
	// TargetPort 是本机反向代理的监听端口。
	TargetPort int
}

type bridgeInstance struct {
	spec BridgeSpec
	ln   net.Listener
	srv  *http.Server
}

// BridgeManager 管理全部子应用网关桥接套接字。
type BridgeManager struct {
	mu     sync.RWMutex
	byID   map[string]*bridgeInstance
	logger *slog.Logger
}

// NewBridgeManager 创建桥接管理器。
func NewBridgeManager(logger *slog.Logger) *BridgeManager {
	if logger == nil {
		logger = slog.Default()
	}
	return &BridgeManager{
		byID:   make(map[string]*bridgeInstance),
		logger: logger,
	}
}

// Ensure 确保某条桥接存在且存活；配置未变且套接字文件仍在时为空操作。
//
// 升级/重装子应用会重建 target 目录并删掉 app.sock，因此这里把
// 「套接字文件是否还在」也纳入幂等判据，文件丢了就重新监听。
func (m *BridgeManager) Ensure(spec BridgeSpec) error {
	if err := validateBridge(spec); err != nil {
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if inst, ok := m.byID[spec.ID]; ok {
		if inst.spec.equal(spec) && IsSocket(spec.SocketPath) {
			return nil
		}
		m.stopLocked(spec.ID)
	}

	ln, err := Listen(spec.SocketPath)
	if err != nil {
		return fmt.Errorf("监听统一网关套接字 %s 失败: %w", spec.SocketPath, err)
	}

	srv := &http.Server{Handler: newBridgeHandler(spec, m.logger)}
	inst := &bridgeInstance{spec: spec, ln: ln, srv: srv}
	m.byID[spec.ID] = inst

	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			m.logger.Warn("统一网关桥接异常退出", "id", spec.ID, "socket", spec.SocketPath, "error", err)
		}
	}()

	m.logger.Info("统一网关桥接已就绪", "id", spec.ID, "prefix", spec.Prefix,
		"socket", spec.SocketPath, "port", spec.TargetPort)
	return nil
}

// Stop 停止指定桥接并清理套接字文件。
func (m *BridgeManager) Stop(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopLocked(id)
}

func (m *BridgeManager) stopLocked(id string) {
	inst, ok := m.byID[id]
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = inst.srv.Shutdown(ctx)
	_ = inst.ln.Close()
	Remove(inst.spec.SocketPath)
	delete(m.byID, id)
	m.logger.Info("统一网关桥接已停止", "id", id, "socket", inst.spec.SocketPath)
}

// StopAll 停止全部桥接（进程退出时调用）。
func (m *BridgeManager) StopAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id := range m.byID {
		m.stopLocked(id)
	}
}

// SocketPath 返回指定链接当前使用的套接字路径；不存在时返回空串。
func (m *BridgeManager) SocketPath(id string) string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if inst, ok := m.byID[id]; ok {
		return inst.spec.SocketPath
	}
	return ""
}

func validateBridge(s BridgeSpec) error {
	if strings.TrimSpace(s.ID) == "" {
		return fmt.Errorf("网关桥接缺少链接 ID")
	}
	if strings.TrimSpace(s.SocketPath) == "" {
		return fmt.Errorf("网关桥接缺少套接字路径")
	}
	if s.TargetPort <= 0 || s.TargetPort > 65535 {
		return fmt.Errorf("网关桥接目标端口 %d 越界", s.TargetPort)
	}
	return nil
}

func (s BridgeSpec) equal(other BridgeSpec) bool {
	return s.AppName == other.AppName &&
		s.Prefix == other.Prefix &&
		s.SocketPath == other.SocketPath &&
		s.TargetPort == other.TargetPort
}

func newBridgeHandler(spec BridgeSpec, logger *slog.Logger) http.Handler {
	target := &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", spec.TargetPort)}
	prefix := strings.TrimRight(spec.Prefix, "/")
	if prefix == "" && spec.AppName != "" {
		prefix = "/app/" + spec.AppName
	}

	rp := &httputil.ReverseProxy{
		Director: func(req *http.Request) {
			req.URL.Scheme = target.Scheme
			req.URL.Host = target.Host
			// Host 保持浏览器访问时的 Host：内层代理据此写 X-Forwarded-Host，
			// 同时它会把真正发往后端的 Host 改成后端主机。
			proto := req.Header.Get("X-Forwarded-Proto")
			if proto == "" {
				if req.TLS != nil {
					proto = "https"
				} else {
					proto = "http"
				}
			}
			req.Header.Set("X-Forwarded-Proto", proto)
		},
		Transport: &http.Transport{
			MaxIdleConns:        64,
			IdleConnTimeout:     90 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			logger.Warn("统一网关桥接转发失败", "id", spec.ID, "target", target.String(), "error", err)
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = fmt.Fprintf(w,
				`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>服务不可用</title></head>`+
					`<body style="font-family:system-ui;padding:2rem"><h2>无法连接到目标服务</h2>`+
					`<p>请确认 QLink2Desktop 正在运行，且对应的本机端口可访问。</p></body></html>`)
		},
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if prefix != "" {
			if p == prefix {
				p = "/"
			} else if strings.HasPrefix(p, prefix+"/") {
				p = strings.TrimPrefix(p, prefix)
			}
		}
		if p == "" {
			p = "/"
		}
		if p != r.URL.Path {
			r = r.Clone(r.Context())
			r.URL.Path = p
			r.URL.RawPath = ""
			if r.URL.RawQuery != "" {
				r.RequestURI = p + "?" + r.URL.RawQuery
			} else {
				r.RequestURI = p
			}
		}
		rp.ServeHTTP(w, r)
	})
}
