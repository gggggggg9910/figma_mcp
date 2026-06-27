.PHONY: build build-go build-plugin test test-go

BIN ?= bin

build: build-go build-plugin

build-go:
	mkdir -p $(BIN)
	go build -o $(BIN)/figma-helper-daemon$(if $(filter Windows_NT,$(OS)),.exe,) ./cmd/figma-helper-daemon
	go build -o $(BIN)/figma-mcp-adapter$(if $(filter Windows_NT,$(OS)),.exe,) ./cmd/figma-mcp-adapter
	go build -o $(BIN)/figma-mcp-go$(if $(filter Windows_NT,$(OS)),.exe,) ./cmd/figma-mcp-go

build-plugin:
	cd plugin && npm install && npm run build:trackman

test: test-go

test-go:
	go test ./...
