#!/usr/bin/env bash
# Command implementations for stoa

build_is_complete() {
    [[ -f "$REPO_DIR/.next/BUILD_ID" ]] && [[ -f "$REPO_DIR/.next/prerender-manifest.json" ]]
}

cmd_install() {
    local use_local=false
    [[ "${1:-}" == "--local" ]] && use_local=true

    log_info "Installing Stoa..."
    echo ""

    # Check and install prerequisites
    check_and_install_prerequisites

    # Prompt for AI CLI installation
    prompt_ai_cli_install

    # Create directory structure
    mkdir -p "$STOA_HOME"

    # Clone, copy local, or update repo
    if [[ -d "$REPO_DIR" ]]; then
        if [[ "$use_local" == true ]]; then
            log_info "Updating from local source..."
            rsync -a --delete --exclude='.git' --exclude='node_modules' --exclude='.next' --exclude='*.db*' "$LOCAL_REPO/" "$REPO_DIR/"
        else
            log_info "Repository already exists, pulling latest..."
            cd "$REPO_DIR"
            git pull --ff-only
        fi
        cd "$REPO_DIR"
    else
        if [[ "$use_local" == true ]]; then
            log_info "Copying from local source..."
            rsync -a --exclude='.git' --exclude='node_modules' --exclude='.next' --exclude='*.db*' "$LOCAL_REPO/" "$REPO_DIR/"
            cd "$REPO_DIR"
            git init
        else
            log_info "Cloning repository..."
            git clone "$REPO_URL" "$REPO_DIR"
            cd "$REPO_DIR"
        fi
    fi

    # Install dependencies
    log_info "Installing dependencies..."
    npm install --include=dev --legacy-peer-deps

    # Force-rebuild native modules (--ignore-scripts=false overrides a global
    # ignore-scripts=true, matching the Node CLI's install/update)
    log_info "Rebuilding native modules..."
    npm rebuild better-sqlite3 node-pty --ignore-scripts=false

    # Build for production
    log_info "Building for production..."
    npm run build

    if ! build_is_complete; then
        log_error "Build incomplete: .next is missing required production artifacts."
        echo "  Re-run the build: npm run build"
        exit 1
    fi

    # Create CLI symlink (prefer ~/.local/bin to avoid sudo)
    log_info "Adding stoa to PATH..."
    local bin_dir="$HOME/.local/bin"
    local needs_path_update=false

    mkdir -p "$bin_dir"
    ln -sf "$REPO_DIR/scripts/stoa" "$bin_dir/stoa"

    # Check if ~/.local/bin is in PATH
    if [[ ":$PATH:" != *":$bin_dir:"* ]]; then
        needs_path_update=true
        # Add to shell profile
        local shell_profile=""
        if [[ -f "$HOME/.zshrc" ]]; then
            shell_profile="$HOME/.zshrc"
        elif [[ -f "$HOME/.bashrc" ]]; then
            shell_profile="$HOME/.bashrc"
        elif [[ -f "$HOME/.bash_profile" ]]; then
            shell_profile="$HOME/.bash_profile"
        fi

        if [[ -n "$shell_profile" ]]; then
            if ! grep -q 'export PATH="$HOME/.local/bin:$PATH"' "$shell_profile" 2>/dev/null; then
                echo '' >> "$shell_profile"
                echo '# Added by Stoa' >> "$shell_profile"
                echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$shell_profile"
            fi
        fi
    fi

    echo ""
    log_success "Stoa installed successfully!"
    echo ""

    if [[ "$needs_path_update" == true ]]; then
        echo "Note: ~/.local/bin was added to your PATH."
        echo "Run 'source ~/.zshrc' or restart your terminal, then:"
        echo ""
    fi

    echo "Next steps:"
    echo "  stoa start     Start the server"
    echo "  stoa status    Show URLs"
}

cmd_start() {
    if is_running; then
        local pid
        pid=$(get_pid)
        log_warn "Stoa is already running (PID: $pid)"
        return 0
    fi

    if [[ ! -d "$REPO_DIR" ]]; then
        log_error "Stoa is not installed. Run 'stoa install' first."
        exit 1
    fi

    if ! build_is_complete; then
        log_error "Production build is missing or incomplete."
        echo "  Run: stoa install"
        exit 1
    fi

    log_info "Starting Stoa..."

    cd "$REPO_DIR"

    # Rotate log if too big (> 10MB)
    if [[ -f "$LOG_FILE" ]]; then
        local size
        size=$(stat -f%z "$LOG_FILE" 2>/dev/null || stat -c%s "$LOG_FILE" 2>/dev/null || echo 0)
        if [[ "$size" -gt 10485760 ]]; then
            mv "$LOG_FILE" "$LOG_FILE.old"
        fi
    fi

    # Start server in background
    PORT="$PORT" nohup npm start >> "$LOG_FILE" 2>&1 &
    local pid=$!
    echo "$pid" > "$PID_FILE"

    # Wait and verify
    sleep 2
    if ! ps -p "$pid" &> /dev/null; then
        log_error "Failed to start Stoa. Check logs: stoa logs"
        rm -f "$PID_FILE"
        exit 1
    fi

    log_success "Stoa started (PID: $pid)"
    echo ""
    echo "  Local:     http://localhost:$PORT"

    local ts_ip
    ts_ip=$(get_tailscale_ip)
    if [[ -n "$ts_ip" ]]; then
        echo "  Tailscale: http://$ts_ip:$PORT"
    fi
    echo ""
    echo "Run 'stoa logs' to view logs"
}

cmd_stop() {
    if ! is_running; then
        log_warn "Stoa is not running"
        rm -f "$PID_FILE"
        return 0
    fi

    local pid
    pid=$(get_pid)
    log_info "Stopping Stoa (PID: $pid)..."

    kill "$pid" 2>/dev/null || true

    # Wait for graceful shutdown with progress
    local count=0
    printf "    Waiting for shutdown"
    while ps -p "$pid" &> /dev/null && [[ $count -lt 10 ]]; do
        printf "."
        sleep 1
        ((count++))
    done
    echo ""

    # Force kill if still running
    if ps -p "$pid" &> /dev/null; then
        log_warn "Force killing..."
        kill -9 "$pid" 2>/dev/null || true
        sleep 1
    fi

    if ps -p "$pid" &> /dev/null; then
        log_error "Failed to stop Stoa: PID $pid is still alive."
        echo "  Kill it manually, then retry:"
        echo "    kill -9 $pid"
        exit 1
    fi

    rm -f "$PID_FILE"
    log_success "Stoa stopped"
}

cmd_restart() {
    cmd_stop
    sleep 1
    cmd_start
}

cmd_run() {
    # Start if not running
    if ! is_running; then
        cmd_start
    fi

    # Wait a moment for server to be ready
    sleep 1

    local url="http://localhost:$PORT"
    log_info "Opening $url..."

    # Open in browser
    if [[ "$OS" == "macos" ]]; then
        open "$url"
    elif command -v xdg-open &> /dev/null; then
        xdg-open "$url"
    elif command -v wslview &> /dev/null; then
        wslview "$url"
    else
        log_warn "Could not detect browser. Open manually: $url"
    fi
}

cmd_status() {
    echo ""
    if is_running; then
        local pid
        pid=$(get_pid)
        echo -e "  Status:    ${GREEN}Running${NC} (PID: $pid)"
        echo "  Port:      $PORT"
        echo "  Local:     http://localhost:$PORT"

        local ts_ip
        ts_ip=$(get_tailscale_ip)
        if [[ -n "$ts_ip" ]]; then
            echo "  Tailscale: http://$ts_ip:$PORT"
        fi

        echo "  Logs:      $LOG_FILE"
        echo "  Install:   $REPO_DIR"
    else
        echo -e "  Status:    ${RED}Stopped${NC}"

        if [[ -d "$REPO_DIR" ]]; then
            echo "  Install:   $REPO_DIR"
            echo ""
            echo "  Run 'stoa start' to start the server"
        else
            echo "  Install:   Not installed"
            echo ""
            echo "  Run 'stoa install' to install"
        fi
    fi
    echo ""
}

cmd_logs() {
    if [[ ! -f "$LOG_FILE" ]]; then
        log_warn "No log file found"
        exit 1
    fi

    tail -f "$LOG_FILE"
}

cmd_update() {
    # Forwarded options must not be silently dropped: accept --channel main
    # (this wrapper always tracks main) and refuse release/unknown options.
    local channel="main"
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --channel)
                if [[ $# -lt 2 ]]; then
                    log_error "Option --channel requires a value (main)."
                    echo "Usage: stoa update [--channel main]"
                    exit 1
                fi
                channel="$2"
                shift 2
                ;;
            --channel=*)
                channel="${1#--channel=}"
                shift
                ;;
            *)
                log_error "Unknown option: $1"
                echo "Usage: stoa update [--channel main]"
                exit 1
                ;;
        esac
    done
    if [[ "$channel" != "main" ]]; then
        log_error "The bash wrapper only updates --channel main (got: $channel)."
        echo "  For the release channel, run:"
        echo "    node \"$REPO_DIR/scripts/stoa.js\" update --channel release"
        exit 1
    fi

    if [[ ! -d "$REPO_DIR" ]]; then
        log_error "Stoa is not installed. Run 'stoa install' first."
        exit 1
    fi

    cd "$REPO_DIR"

    # npm-global installs aren't git checkouts — they can't self-update via git.
    # Use -e (not -d): in a git worktree, .git is a FILE, not a directory.
    if [[ ! -e .git ]]; then
        log_error "This install isn't a git checkout, so it can't update via git."
        echo "  Update the npm package instead:"
        echo "    npm install -g @johnisag/stoa@latest"
        exit 1
    fi

    # Next.js rewrites next-env.d.ts on every build, so the tree is perpetually
    # "dirty" there even when untouched. Quietly discard such autogenerated files
    # (the rebuild regenerates them) so a routine update never demands a stash.
    # Genuine local edits are still protected by the check below.
    git checkout -- next-env.d.ts 2>/dev/null || true

    # Don't clobber genuine uncommitted local changes with a checkout/pull.
    if [[ -n "$(git status --porcelain)" ]]; then
        log_error "You have uncommitted local changes in $REPO_DIR."
        echo "  Those look like real edits, so the update won't touch them."
        echo "  Commit them (or 'git stash'), then re-run 'stoa update'."
        exit 1
    fi

    local was_running=false
    if is_running; then
        was_running=true
        cmd_stop
    fi

    log_info "Updating from $(git remote get-url origin 2>/dev/null || echo origin)"
    local before after
    before=$(git rev-parse --short HEAD)

    # Run the risky steps without set -e so a failure restarts the existing
    # version instead of aborting with the server left down.
    set +e
    # Pin to main so an install left on a (now-deleted) feature branch still updates.
    git fetch origin --tags && git checkout main && git pull --ff-only origin main
    local pull_rc=$?
    set -e
    if [[ $pull_rc -ne 0 ]]; then
        log_error "Update failed (git pull — local main may have diverged)."
        if [[ "$was_running" == true ]]; then
            log_warn "Restarting the server with the existing version..."
            cmd_start
        fi
        exit 1
    fi

    after=$(git rev-parse --short HEAD)
    if [[ "$before" == "$after" ]]; then
        log_success "Already up to date ($after)"
    else
        log_info "Updated $before -> $after"
        set +e
        npm install --include=dev --legacy-peer-deps \
            && npm rebuild better-sqlite3 node-pty --ignore-scripts=false \
            && npm run build
        local build_rc=$?
        set -e
        if [[ $build_rc -ne 0 ]]; then
            log_error "Update failed (dependency install/build)."
            if [[ "$was_running" == true ]]; then
                log_warn "Restarting the server with the existing version..."
                cmd_start
            fi
            exit 1
        fi
        if ! build_is_complete; then
            log_error "Update failed (build incomplete)."
            if [[ "$was_running" == true ]]; then
                log_warn "Restarting the server with the existing version..."
                cmd_start
            fi
            exit 1
        fi
        log_success "Update complete!"
    fi

    if [[ "$was_running" == true ]]; then
        cmd_start
    fi
}

cmd_uninstall() {
    # --yes skips the question, as it does for the Node CLI's uninstall.
    local arg
    for arg in "$@"; do
        case "$arg" in
            --yes) local assume_yes=true ;;
            *)
                log_error "Unknown option: $arg"
                echo "Usage: stoa uninstall [--yes]"
                exit 1
                ;;
        esac
    done

    echo ""
    log_warn "This will remove Stoa and all its data."

    if [[ "${assume_yes:-}" != "true" ]] && ! prompt_yn "Are you sure?" "n"; then
        log_info "Cancelled"
        exit 0
    fi

    # Detect if installed via npm (check if script is in node_modules)
    local installed_via_npm=false
    if [[ "$SCRIPT_DIR" == *"node_modules"* ]]; then
        installed_via_npm=true
    fi

    # Stop if running
    if is_running; then
        cmd_stop
    fi

    # Clean up any auto-start config left by older versions. The launchd/systemd
    # enable/disable feature was removed — Stoa is manual start/stop/update only.
    launchctl unload "$HOME/Library/LaunchAgents/com.stoa.plist" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/com.stoa.plist" 2>/dev/null || true
    systemctl --user disable stoa 2>/dev/null || true
    rm -f "$HOME/.config/systemd/user/stoa.service" 2>/dev/null || true

    # Remove CLI symlink (only for non-npm installs)
    if [[ "$installed_via_npm" == false ]]; then
        if [[ -L "$HOME/.local/bin/stoa" ]]; then
            log_info "Removing CLI symlink..."
            rm -f "$HOME/.local/bin/stoa"
        elif [[ -L "/usr/local/bin/stoa" ]]; then
            # Legacy location
            log_info "Removing CLI symlink..."
            sudo rm -f "/usr/local/bin/stoa"
        fi
    fi

    # Remove installation directory
    if [[ -d "$STOA_HOME" ]]; then
        log_info "Removing $STOA_HOME..."
        rm -rf "$STOA_HOME"
    fi

    log_success "Stoa uninstalled"

    # If installed via npm, provide instructions to remove the global package
    if [[ "$installed_via_npm" == true ]]; then
        echo ""
        log_info "To completely remove the CLI, run:"
        echo "  npm uninstall -g @johnisag/stoa"
    fi
}

# doctor, share and statusline live only in the Node CLI. exec, so Ctrl+C
# reaches the tunnel that `share` keeps in the foreground.
cmd_node_cli() {
    if [[ ! -f "$REPO_DIR/scripts/stoa.js" ]]; then
        log_error "Stoa is not installed. Run 'stoa install' first."
        exit 1
    fi

    exec node "$REPO_DIR/scripts/stoa.js" "$@"
}

cmd_start_foreground() {
    if [[ ! -d "$REPO_DIR" ]]; then
        log_error "Stoa is not installed."
        exit 1
    fi

    cd "$REPO_DIR"

    if ! build_is_complete; then
        log_error "Production build is missing or incomplete."
        echo "  Run: stoa install"
        exit 1
    fi

    # Create PID file before exec (PID stays the same after exec)
    echo "$$" > "$PID_FILE"

    exec env PORT="$PORT" npm start
}

cmd_help() {
    echo ""
    echo -e "${BOLD}Stoa${NC} - Self-hosted AI coding session manager"
    echo ""
    echo "Usage: stoa <command>"
    echo ""
    echo "Commands:"
    echo "  install     Install Stoa (auto-installs dependencies)"
    echo "  run         Start server and open in browser"
    echo "  start       Start the server in background"
    echo "  stop        Stop the server"
    echo "  restart     Restart the server"
    echo "  status      Show server status and URLs"
    echo "  logs        Tail server logs"
    echo "  update      Update to latest version"
    echo "  uninstall   Remove Stoa and all its data (asks first; --yes to skip)"
    echo "  doctor      Run preflight environment checks"
    echo "  share       Share securely over a tunnel (Tailscale/cloudflared) with a QR"
    echo ""
    echo "Environment variables:"
    echo "  STOA_HOME   Installation directory (default: ~/.stoa)"
    echo "  STOA_PORT   Server port (default: 3011)"
    echo ""
}
