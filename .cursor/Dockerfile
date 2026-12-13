FROM node:26-bookworm

# Exercise the worktree shell integration and keep repository search available.
RUN apt-get update \
    && apt-get install -y --no-install-recommends zsh ripgrep \
    && rm -rf /var/lib/apt/lists/*

USER node
