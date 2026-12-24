#!/usr/bin/env bash
# AI CLI detection and installation for stoa

detect_ai_clis() {
    local installed=()

    # The `cli` of every provider in lib/providers/registry.ts. Keep the two
    # lists alike: a missing one makes the installer offer another agent to
    # someone who already has Stoa's requirement.
    command -v claude &> /dev/null && installed+=("claude")
    command -v codex &> /dev/null && installed+=("codex")
    command -v hermes &> /dev/null && installed+=("hermes")
    command -v kilo &> /dev/null && installed+=("kilo")
    command -v kimi &> /dev/null && installed+=("kimi")
    command -v prime-agent &> /dev/null && installed+=("prime-agent")
    command -v opencode &> /dev/null && installed+=("opencode")
    command -v freehand &> /dev/null && installed+=("freehand")
    command -v qwen &> /dev/null && installed+=("qwen")

    echo "${installed[*]}"
}

install_claude_code() {
    if command -v claude &> /dev/null; then
        log_success "Claude Code already installed"
        return 0
    fi

    remote_install_guard "Claude Code" || return 1

    log_info "Installing Claude Code..."
    curl -fsSL https://claude.ai/install.sh | bash

    if is_interactive; then
        log_info "Authenticating Claude Code..."
        echo ""
        echo "Please complete the authentication in your browser."
        read -p "Press Enter when ready to continue..." -r
        claude auth login
    else
        log_info "Run 'claude' to authenticate when ready"
    fi
}

install_codex() {
    if command -v codex &> /dev/null; then
        log_success "Codex already installed"
        return 0
    fi

    log_info "Installing Codex..."
    npm install -g @openai/codex

    log_info "Authenticating Codex..."
    echo ""
    echo "Please set your OPENAI_API_KEY environment variable."
    echo "Get your key at: https://platform.openai.com/api-keys"
}

skip_ai_cli_install() {
    log_info "Skipping AI CLI installation"
    echo ""
    echo "Install one of these before using Stoa:"
    echo "  Claude Code: npm install -g @anthropic-ai/claude-code"
    echo "  Codex:       npm install -g @openai/codex"
    echo ""
}

prompt_ai_cli_install() {
    local installed
    installed=$(detect_ai_clis)

    if [[ -n "$installed" ]]; then
        log_success "Found AI CLI(s): $installed"
        return 0
    fi

    echo ""
    log_warn "No AI coding CLI detected"
    echo ""
    echo "Stoa supports these AI coding assistants:"
    echo ""
    echo "  1) Claude Code (Anthropic) - Recommended"
    echo "  2) Codex (OpenAI)"
    echo "  3) Skip - I'll install one myself"
    echo ""

    # Non-interactive installs skip the AI CLI rather than running a guarded
    # remote installer by default (which would fail closed and abort set -e).
    if ! is_interactive; then
        skip_ai_cli_install
        return 0
    fi

    read -p "Which would you like to install? [1-3, default: 1] " -r choice
    echo ""

    case "${choice:-1}" in
        1) install_claude_code ;;
        2) install_codex ;;
        3) skip_ai_cli_install ;;
        *) log_warn "Invalid choice, skipping" ;;
    esac
}
