// A deterministic static-binary omega-bridge/1 fixture, not an LLM or a deployment simulation.
package main

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// The root-only Docker target sets this at link time; the normal fixture needs no privilege.
var requiresRoot = "false"

type savedState struct {
	First json.RawMessage `json:"first"`
	Turns int             `json:"turns"`
	UID   int             `json:"uid"`
}

type runRequest struct {
	EntryID     string          `json:"entryId"`
	Input       json.RawMessage `json:"input"`
	Previous    *savedState     `json:"previous"`
	ContentLane bool            `json:"contentLane"`
}

func reply(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func frame(w http.ResponseWriter, kind string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, data)
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	return err
}

func main() {
	if requiresRoot == "true" && os.Geteuid() != 0 {
		fmt.Fprintln(os.Stderr, "container-go root-only fixture requires root; Omega deployment must remain non-root")
		os.Exit(78)
	}
	port, err := strconv.Atoi(os.Getenv("OMEGA_BRIDGE_PORT"))
	token := os.Getenv("OMEGA_BRIDGE_TOKEN")
	if err != nil || port < 1 || port > 65535 || token == "" || os.Getenv("OMEGA_BRIDGE_PROTOCOL") != "omega-bridge/1" {
		fmt.Fprintln(os.Stderr, "container-go needs the omega-bridge/1 process environment")
		os.Exit(2)
	}
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0) // The ordinary Studio worker closed the process's lifetime pipe.
	}()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			reply(w, http.StatusUnauthorized, map[string]any{})
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/omega-bridge/v1/health":
			reply(w, http.StatusOK, map[string]any{})
		case r.Method == http.MethodGet && r.URL.Path == "/omega-bridge/v1/describe":
			reply(w, http.StatusOK, map[string]any{
				"protocol": "omega-bridge/1",
				"agent": map[string]any{"language": "go", "version": runtime.Version()},
				"entries": []any{map[string]any{
					"id": "agent", "label": "Static Go memory fixture", "state": "save",
					"streams": []string{"message"}, "interrupts": false, "requiredEnv": []string{},
				}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/omega-bridge/v1/runs":
			var run runRequest
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&run) != nil || run.EntryID != "agent" || len(run.Input) == 0 {
				reply(w, http.StatusBadRequest, map[string]any{})
				return
			}
			state := savedState{First: run.Input, Turns: 1, UID: os.Geteuid()}
			if run.Previous != nil && len(run.Previous.First) > 0 {
				state.First = run.Previous.First
				state.Turns = run.Previous.Turns + 1
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			if run.ContentLane {
				if frame(w, "message", map[string]any{"text": fmt.Sprintf("turn %d; first: %s", state.Turns, state.First)}) != nil {
					return
				}
			}
			_ = frame(w, "final", map[string]any{"output": state, "save": state})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/omega-bridge/v1/runs/") && strings.HasSuffix(r.URL.Path, "/cancel"):
			reply(w, http.StatusOK, map[string]any{}) // C1/C2 turns complete synchronously.
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/omega-bridge/v1/threads/"):
			w.WriteHeader(http.StatusNoContent) // State belongs to Omega's save tier, not this process.
		default:
			reply(w, http.StatusNotFound, map[string]any{})
		}
	})
	server := &http.Server{Addr: "127.0.0.1:" + strconv.Itoa(port), Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	if err := server.ListenAndServe(); err != nil {
		fmt.Fprintln(os.Stderr, "container-go could not serve the bridge")
		os.Exit(1)
	}
}
