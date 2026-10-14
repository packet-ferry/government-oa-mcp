#!/bin/bash
# 编译 oa-helper（需要 Xcode Command Line Tools 的 swiftc）
set -euo pipefail
cd "$(dirname "$0")"
command -v swiftc >/dev/null || { echo "未找到 swiftc，请先安装 Xcode Command Line Tools: xcode-select --install" >&2; exit 1; }
mkdir -p bin
swiftc -O -o bin/oa-helper oa-helper.swift
echo "已生成 $(pwd)/bin/oa-helper"
