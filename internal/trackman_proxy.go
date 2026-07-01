package internal

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

var trackmanLogger = log.New(log.Writer(), "[trackman] ", 0)

type cachedTrackmanAsset struct {
	bytes       []byte
	contentType string
	etag        string
}

type pendingTrackmanAsset struct {
	nodeID string
	format string
}

type TrackManProxy struct {
	bridge      *Bridge
	assetBridge *Bridge

	mu               sync.RWMutex
	exportMu         sync.Mutex
	fileCache        map[string]interface{}
	pathFileCaches   map[string]map[string]interface{}
	imageRefToNodeID map[string]string
	assets           map[string]cachedTrackmanAsset
	pendingAssets    map[string]pendingTrackmanAsset
}

func NewTrackManProxy(bridge *Bridge, assetBridge *Bridge) *TrackManProxy {
	return &TrackManProxy{
		bridge:           bridge,
		assetBridge:      assetBridge,
		imageRefToNodeID: make(map[string]string),
		assets:           make(map[string]cachedTrackmanAsset),
		pendingAssets:    make(map[string]pendingTrackmanAsset),
	}
}

func (p *TrackManProxy) Register(mux *http.ServeMux) {
	mux.HandleFunc("/health", p.handleHealth)
	mux.HandleFunc("/debug/export-probe", p.handleExportProbe)
	mux.HandleFunc("/assets/", p.handleAsset)
	mux.HandleFunc("/v1/navigate", p.handleNavigate)
	mux.HandleFunc("/v1/files/", p.handleFiles)
	mux.HandleFunc("/v1/images/", p.handleImages)
}

func (p *TrackManProxy) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	p.mu.RLock()
	cachedAssets := len(p.assets)
	hasFileCache := p.fileCache != nil
	p.mu.RUnlock()

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":                      true,
		"trackmanPluginConnected": p.bridge.IsConnected(),
		"hasFileCache":            hasFileCache,
		"cachedAssets":            cachedAssets,
	})
}

func (p *TrackManProxy) handleExportProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	ids := splitIDs(r.URL.Query().Get("ids"))
	if len(ids) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"status": 400, "err": "ids is required"})
		return
	}

	format := r.URL.Query().Get("format")
	if format == "" {
		format = "png"
	}
	timeoutMs := 15000
	if raw := r.URL.Query().Get("timeoutMs"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			timeoutMs = parsed
		}
	}

	resp, err := p.bridge.Send(r.Context(), "trackman_export_probe", []string{ids[0]}, map[string]interface{}{
		"ids":       []string{ids[0]},
		"format":    format,
		"scale":     1,
		"timeoutMs": timeoutMs,
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]interface{}{"status": 502, "err": err.Error()})
		return
	}
	if resp.Error != "" {
		writeJSON(w, http.StatusBadGateway, map[string]interface{}{"status": 502, "err": resp.Error})
		return
	}
	writeJSON(w, http.StatusOK, resp.Data)
}

func (p *TrackManProxy) handleFiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	path := strings.TrimPrefix(r.URL.Path, "/v1/files/")
	if path == "" {
		writeJSON(w, http.StatusNotFound, map[string]interface{}{"status": 404, "err": "missing file key"})
		return
	}

	if strings.HasSuffix(path, "/images") {
		p.handleFileImages(w, r)
		return
	}

	if strings.Contains(path, "/nodes") {
		p.handleNodes(w, r)
		return
	}

	p.handleFile(w, r)
}

func (p *TrackManProxy) handleFile(w http.ResponseWriter, r *http.Request) {
	ids := splitIDs(r.URL.Query().Get("ids"))
	paths := splitPaths(r.URL.Query().Get("paths"))
	data, err := p.getFileData(r.Context(), ids, paths)
	if err != nil {
		writeProxyError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, data)
}

func (p *TrackManProxy) handleNodes(w http.ResponseWriter, r *http.Request) {
	ids := splitIDs(r.URL.Query().Get("ids"))
	if len(ids) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"status": 400, "err": "ids is required"})
		return
	}

	resp, err := p.bridge.Send(r.Context(), "trackman_get_nodes", ids, map[string]interface{}{"ids": ids})
	if err != nil {
		writeProxyError(w, err)
		return
	}
	if resp.Error != "" {
		writeProxyError(w, errors.New(resp.Error))
		return
	}
	writeJSON(w, http.StatusOK, resp.Data)
}

func (p *TrackManProxy) handleFileImages(w http.ResponseWriter, r *http.Request) {
	paths := splitPaths(r.URL.Query().Get("paths"))
	data, err := p.getFileData(r.Context(), nil, paths)
	if err != nil {
		writeProxyError(w, err)
		return
	}
	p.rebuildImageRefIndex(data)

	p.mu.RLock()
	refs := make([]string, 0, len(p.imageRefToNodeID))
	nodeIDs := make([]string, 0, len(p.imageRefToNodeID))
	for imageRef, nodeID := range p.imageRefToNodeID {
		refs = append(refs, imageRef)
		nodeIDs = append(nodeIDs, nodeID)
	}
	p.mu.RUnlock()

	assetIDs, err := p.exportNodeAssets(r.Context(), nodeIDs, "png")
	if err != nil {
		writeProxyError(w, err)
		return
	}

	images := map[string]string{}
	for i, imageRef := range refs {
		images[imageRef] = p.assetURL(r, assetIDs[i])
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"error":  false,
		"status": 200,
		"meta": map[string]interface{}{
			"images": images,
		},
		"i18n": nil,
	})
}

func (p *TrackManProxy) handleImages(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	ids := splitIDs(r.URL.Query().Get("ids"))
	if len(ids) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"status": 400, "err": "ids is required"})
		return
	}
	format := strings.ToLower(r.URL.Query().Get("format"))
	if format != "svg" {
		format = "png"
	}

	assetIDs, err := p.exportNodeAssets(r.Context(), ids, format)
	if err != nil {
		writeProxyError(w, err)
		return
	}

	// Do not batch-export in a background goroutine: it holds exportMu and blocks
	// concurrent GET /assets/{id}.png (ensureAssetExported) until the whole batch finishes.

	images := map[string]string{}
	for i, nodeID := range ids {
		images[nodeID] = p.assetURL(r, assetIDs[i])
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"images": images})
}

func (p *TrackManProxy) handleAsset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	assetID, err := url.PathUnescape(strings.TrimPrefix(r.URL.Path, "/assets/"))
	if err != nil || assetID == "" {
		http.Error(w, "bad asset id", http.StatusBadRequest)
		return
	}
	assetID = canonicalAssetID(assetID)

	p.mu.RLock()
	asset, ok := p.assets[assetID]
	p.mu.RUnlock()
	if !ok {
		if err := p.ensureAssetExported(r.Context(), assetID); err != nil {
			writeProxyError(w, err)
			return
		}
		p.mu.RLock()
		asset, ok = p.assets[assetID]
		p.mu.RUnlock()
		if !ok {
			http.Error(w, "asset not found", http.StatusNotFound)
			return
		}
	}

	if r.Header.Get("If-None-Match") == fmt.Sprintf("%q", asset.etag) {
		w.Header().Set("ETag", fmt.Sprintf("%q", asset.etag))
		w.WriteHeader(http.StatusNotModified)
		return
	}

	w.Header().Set("Content-Type", asset.contentType)
	w.Header().Set("ETag", fmt.Sprintf("%q", asset.etag))
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(asset.bytes); err != nil {
		trackmanLogger.Printf("write asset %s: %v", assetID, err)
	}
}

func (p *TrackManProxy) handleNavigate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	pageName := strings.TrimSpace(r.URL.Query().Get("pageName"))
	if pageName == "" && r.Method == http.MethodPost {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"status": 400, "err": "failed to read body"})
			return
		}
		var payload map[string]interface{}
		if err := json.Unmarshal(body, &payload); err == nil {
			if raw, ok := payload["pageName"].(string); ok {
				pageName = strings.TrimSpace(raw)
			}
		}
	}
	if pageName == "" {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"status": 400, "err": "pageName is required"})
		return
	}

	data, err := p.navigateToPage(r.Context(), pageName)
	if err != nil {
		writeProxyError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, data)
}

func (p *TrackManProxy) navigateToPage(ctx context.Context, pageName string) (map[string]interface{}, error) {
	resp, err := p.bridge.Send(ctx, "trackman_navigate_to_page", nil, map[string]interface{}{
		"pageName": pageName,
	})
	if err != nil {
		return nil, err
	}
	if resp.Error != "" {
		if strings.Contains(resp.Error, "Unknown request type") {
			trackmanLogger.Printf("navigate to %s skipped — reload TrackMan plugin in Figma (Ctrl+Alt+P)", pageName)
			return map[string]interface{}{
				"skipped":  true,
				"pageName": pageName,
			}, nil
		}
		return nil, errors.New(resp.Error)
	}
	return asMap(resp.Data)
}

func (p *TrackManProxy) ensurePagesForPaths(ctx context.Context, paths []string) error {
	for _, pageName := range pageNamesFromPaths(paths) {
		if _, err := p.navigateToPage(ctx, pageName); err != nil {
			return err
		}
	}
	return nil
}

func pageNamesFromPaths(paths []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(paths))
	for _, path := range paths {
		segments := strings.Split(path, "/")
		if len(segments) == 0 {
			continue
		}
		pageName := strings.TrimSpace(segments[0])
		if pageName == "" || seen[pageName] {
			continue
		}
		seen[pageName] = true
		out = append(out, pageName)
	}
	return out
}

func (p *TrackManProxy) getFileData(ctx context.Context, ids []string, paths []string) (map[string]interface{}, error) {
	pathCacheKey := ""
	if len(ids) == 0 && len(paths) > 0 {
		pathCacheKey = strings.Join(paths, "|")
		p.mu.RLock()
		if p.pathFileCaches != nil {
			if cached, ok := p.pathFileCaches[pathCacheKey]; ok {
				defer p.mu.RUnlock()
				return cached, nil
			}
		}
		p.mu.RUnlock()
	}

	useCache := len(ids) == 0 && len(paths) == 0
	if useCache {
		p.mu.RLock()
		if p.fileCache != nil {
			defer p.mu.RUnlock()
			return p.fileCache, nil
		}
		p.mu.RUnlock()
	}

	resp, err := p.bridge.Send(ctx, "trackman_get_file", ids, map[string]interface{}{
		"ids":   ids,
		"paths": paths,
	})
	if err != nil {
		return nil, err
	}
	if resp.Error != "" {
		return nil, errors.New(resp.Error)
	}

	data, err := asMap(resp.Data)
	if err != nil {
		return nil, err
	}

	if useCache {
		p.mu.Lock()
		p.fileCache = data
		p.mu.Unlock()
	}
	if pathCacheKey != "" {
		p.mu.Lock()
		if p.pathFileCaches == nil {
			p.pathFileCaches = make(map[string]map[string]interface{})
		}
		p.pathFileCaches[pathCacheKey] = data
		p.mu.Unlock()
	}

	p.rebuildImageRefIndex(data)

	return data, nil
}

func (p *TrackManProxy) rebuildImageRefIndex(data map[string]interface{}) {
	index := map[string]string{}
	var walk func(interface{})
	walk = func(raw interface{}) {
		node, ok := raw.(map[string]interface{})
		if !ok {
			return
		}
		nodeID, _ := node["id"].(string)
		if fills, ok := node["fills"].([]interface{}); ok && nodeID != "" {
			for _, rawFill := range fills {
				fill, ok := rawFill.(map[string]interface{})
				if !ok {
					continue
				}
				if fill["type"] == "IMAGE" {
					if imageRef, _ := fill["imageRef"].(string); imageRef != "" {
						if _, exists := index[imageRef]; !exists {
							index[imageRef] = nodeID
						}
					}
				}
			}
		}
		if children, ok := node["children"].([]interface{}); ok {
			for _, child := range children {
				walk(child)
			}
		}
	}

	if document, ok := data["document"]; ok {
		walk(document)
	}

	p.mu.Lock()
	p.imageRefToNodeID = index
	p.mu.Unlock()
}

func (p *TrackManProxy) exportNodeAssets(ctx context.Context, nodeIDs []string, format string) ([]string, error) {
	if len(nodeIDs) == 0 {
		return []string{}, nil
	}
	if format != "svg" {
		format = "png"
	}

	p.mu.Lock()
	defer p.mu.Unlock()

	assetIDs := make([]string, 0, len(nodeIDs))
	for _, nodeID := range nodeIDs {
		assetID := fmt.Sprintf("%s.%s", sanitizeAssetID(nodeID), format)
		assetIDs = append(assetIDs, assetID)
		if _, ok := p.assets[assetID]; !ok {
			p.pendingAssets[assetID] = pendingTrackmanAsset{
				nodeID: nodeID,
				format: format,
			}
		}
	}
	return assetIDs, nil
}

func (p *TrackManProxy) ensureAssetExported(ctx context.Context, assetID string) error {
	p.mu.RLock()
	if _, ok := p.assets[assetID]; ok {
		p.mu.RUnlock()
		return nil
	}
	pending, ok := p.pendingAssets[assetID]
	p.mu.RUnlock()
	if !ok {
		format := "png"
		if strings.HasSuffix(strings.ToLower(assetID), ".svg") {
			format = "svg"
		}
		pending = pendingTrackmanAsset{
			nodeID: nodeIDFromAssetID(assetID),
			format: format,
		}
		p.mu.Lock()
		p.pendingAssets[assetID] = pending
		p.mu.Unlock()
	}

	p.exportMu.Lock()
	defer p.exportMu.Unlock()

	p.mu.RLock()
	if _, ok := p.assets[assetID]; ok {
		p.mu.RUnlock()
		return nil
	}
	p.mu.RUnlock()

	resp, err := p.bridge.Send(ctx, "trackman_export_nodes", []string{pending.nodeID}, map[string]interface{}{
		"ids":    []string{pending.nodeID},
		"format": pending.format,
		"scale":  1,
	})
	if err != nil {
		return err
	}
	if resp.Error != "" {
		return errors.New(resp.Error)
	}
	if err := p.storeExportedAssets(resp.Data, pending.format); err != nil {
		return err
	}
	return nil
}

func (p *TrackManProxy) batchExportAssets(ctx context.Context, nodeIDs []string, format string) error {
	if len(nodeIDs) == 0 {
		return nil
	}

	p.exportMu.Lock()
	defer p.exportMu.Unlock()

	missing := make([]string, 0, len(nodeIDs))
	for _, nodeID := range nodeIDs {
		assetID := fmt.Sprintf("%s.%s", sanitizeAssetID(nodeID), format)
		p.mu.RLock()
		_, ok := p.assets[assetID]
		p.mu.RUnlock()
		if !ok {
			missing = append(missing, nodeID)
		}
	}
	if len(missing) == 0 {
		return nil
	}

	const batchSize = 1
	for start := 0; start < len(missing); start += batchSize {
		end := start + batchSize
		if end > len(missing) {
			end = len(missing)
		}
		chunk := missing[start:end]
		chunkCtx, cancel := context.WithTimeout(ctx, 300*time.Second)
		resp, err := p.bridge.Send(chunkCtx, "trackman_export_nodes", chunk, map[string]interface{}{
			"ids":    chunk,
			"format": format,
			"scale":  1,
		})
		cancel()
		if err != nil {
			trackmanLogger.Printf("batch export chunk failed: %v", err)
			continue
		}
		if resp.Error != "" {
			trackmanLogger.Printf("batch export chunk plugin error: %s", resp.Error)
			continue
		}
		if err := p.storeExportedAssets(resp.Data, format); err != nil {
			trackmanLogger.Printf("batch export chunk stored with warning: %v", err)
		}
	}
	return nil
}

func (p *TrackManProxy) storeExportedAssets(data interface{}, format string) error {
	wrapper, err := asMap(data)
	if err != nil {
		return err
	}
	rawExports, ok := wrapper["exports"].([]interface{})
	if !ok {
		if nested, nestedOK := wrapper["data"].(map[string]interface{}); nestedOK {
			rawExports, ok = nested["exports"].([]interface{})
		}
	}
	if !ok {
		return fmt.Errorf("plugin response missing exports")
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	for _, rawExport := range rawExports {
		item, ok := rawExport.(map[string]interface{})
		if !ok {
			continue
		}
		nodeID, _ := item["nodeId"].(string)
		encoded, _ := item["base64"].(string)
		if nodeID == "" || encoded == "" {
			continue
		}
		bytes, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return fmt.Errorf("decode asset %s: %w", nodeID, err)
		}
		sum := sha1.Sum(bytes)
		contentType := "image/png"
		if format == "svg" {
			contentType = "image/svg+xml"
		}
		p.assets[fmt.Sprintf("%s.%s", sanitizeAssetID(nodeID), format)] = cachedTrackmanAsset{
			bytes:       bytes,
			contentType: contentType,
			etag:        hex.EncodeToString(sum[:]),
		}
	}
	return nil
}

func (p *TrackManProxy) assetURL(r *http.Request, assetID string) string {
	host := r.Host
	if host == "" {
		host = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s/assets/%s", host, url.PathEscape(assetID))
}

func splitIDs(value string) []string {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	ids := make([]string, 0, len(parts))
	for _, part := range parts {
		id := strings.TrimSpace(part)
		if id != "" {
			ids = append(ids, NormalizeNodeID(id))
		}
	}
	return ids
}

func splitPaths(value string) []string {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	paths := make([]string, 0, len(parts))
	for _, part := range parts {
		path := strings.TrimSpace(part)
		if path != "" {
			paths = append(paths, path)
		}
	}
	return paths
}

func asMap(value interface{}) (map[string]interface{}, error) {
	if m, ok := value.(map[string]interface{}); ok {
		return m, nil
	}
	b, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	var out map[string]interface{}
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func sanitizeAssetID(value string) string {
	replacer := strings.NewReplacer(":", "-", ";", "-", "/", "-", "\\", "-", " ", "-")
	return replacer.Replace(value)
}

func canonicalAssetID(assetID string) string {
	base := assetID
	ext := "png"
	if dot := strings.LastIndex(base, "."); dot >= 0 {
		ext = strings.ToLower(base[dot+1:])
		base = base[:dot]
	}
	if ext != "svg" {
		ext = "png"
	}
	return fmt.Sprintf("%s.%s", sanitizeAssetID(base), ext)
}

func nodeIDFromAssetID(assetID string) string {
	base := assetID
	if dot := strings.LastIndex(base, "."); dot >= 0 {
		base = base[:dot]
	}
	if idx := strings.Index(base, "-"); idx > 0 {
		return NormalizeNodeID(base[:idx] + ":" + base[idx+1:])
	}
	return NormalizeNodeID(base)
}

func writeProxyError(w http.ResponseWriter, err error) {
	writeJSON(w, http.StatusBadGateway, map[string]interface{}{
		"status": 502,
		"err":    err.Error(),
	})
}

func writeJSON(w http.ResponseWriter, status int, body interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		trackmanLogger.Printf("encode response: %v", err)
	}
}
