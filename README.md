<div align="center">

# Windows Development Sandbox

**A throwaway Windows machine for every project, with or without an AI agent.**

[![Release](https://img.shields.io/github/v/release/JoshDiDuca/windows-development-sandbox?label=release)](https://github.com/JoshDiDuca/windows-development-sandbox/releases/latest)
[![npm](https://img.shields.io/npm/v/windows-development-sandbox?logo=npm&label=npm)](https://www.npmjs.com/package/windows-development-sandbox)
[![CI](https://github.com/JoshDiDuca/windows-development-sandbox/actions/workflows/ci.yml/badge.svg)](https://github.com/JoshDiDuca/windows-development-sandbox/actions/workflows/ci.yml)
![Windows 10/11 Pro, Enterprise, Education](https://img.shields.io/badge/Windows-10%20%7C%2011%20Pro-0078D4)
![MIT](https://img.shields.io/badge/license-MIT-green)

</div>

- **Run `sandbox` in a project folder** to get a clean Windows Sandbox for it.
- **Tools install themselves**: the languages, databases and agents your project needs.
- **Your PC stays out of reach**: the sandbox sees your project, not the rest of your files.
- **Close it and it is gone.** Your project, tools, databases and logins are kept for next time.

## Install

In PowerShell:

```powershell
irm https://github.com/JoshDiDuca/windows-development-sandbox/releases/latest/download/install.ps1 | iex
```

- Needs Windows 10 or 11 **Pro, Enterprise or Education**.
- Offers to turn on Windows Sandbox if it is off.
- Brings its own Node.js. Already have Node.js 22+? `npm install -g windows-development-sandbox` works too.

More: [install options and uninstalling](docs/install.md)

## Quick start

```powershell
cd C:\code\my-app
sandbox claude
```

- The first start downloads what the project needs, which takes a few minutes. Later starts are much faster.
- Prefer a menu? Run `sandbox` on its own.

## Everyday commands

| Command                    | What it does                                             |
| -------------------------- | -------------------------------------------------------- |
| `sandbox`                  | Open the menu                                            |
| `sandbox claude`           | Start an agent (`codex`, `gemini`, `opencode` ...)       |
| `sandbox claude -t`        | Start it in this terminal (Ctrl+] detaches)              |
| `sandbox start`            | Start a sandbox with no agent                            |
| `sandbox sessions`         | List what is running                                     |
| `sandbox attach`           | Go back to a running session                             |
| `sandbox resume`           | Reopen your last sessions after a restart or crash       |
| `sandbox exec -- npm test` | Run a command inside                                     |
| `sandbox db`               | List, start or stop databases                            |
| `sandbox stop`             | Shut the sandbox down                                    |
| `sandbox doctor`           | Check for problems and offer to fix them                 |
| `sandbox update`           | Install the newest version (`--rollback` goes back one)  |

More: [every command](docs/commands.md)

## What you get

- **Agents:** Claude Code, Codex, Gemini, opencode, Qwen, Copilot, Aider and more.
- **Languages:** Node, Python, Rust, C/C++, .NET, Go, Java, Ruby, PHP, Deno and Bun.
- **Game engines:** Unreal Engine and Unity.
- **Databases:** PostgreSQL, MySQL, MongoDB, Redis and DynamoDB Local.
- **Apps:** VS Code, Windows Terminal and about 80 optional extras.
- **Several projects at once:** run `sandbox claude` in another project and it joins the running sandbox.
- **Several logins:** keep work and personal accounts side by side.
- **Git from your PC:** review, commit and push with `sandbox git`, without running the repo's hooks.
- **Your setup comes along:** Claude settings, MCP servers and conversation history.

## Safety

- Agents see only the project folders you open.
- Your home network is blocked.
- Saved logins are encrypted for your Windows user.
- When a session ends, the programs it started end too.
- Under heavy load, builds slow down first to protect the sandbox and your PC.

More: [how your PC is protected](docs/security.md)

## Beta and alpha

Off until you turn them on.

- **Web UI** (beta): use your sandboxes from a browser. Run `sandbox web open`. [Guide](docs/web-ui.md)
- **Contained storage** (beta): keep tools and logins in one disk image. [Guide](docs/configuration.md#contained-storage-beta)
- **VPN** (alpha): send the sandbox's traffic through a VPN. Not confirmed working yet. [Guide](docs/vpn.md)
- **HCS engine** (alpha): run agents in a container. You can check your PC for it, but not start it yet.

## Good to know

- Windows runs one sandbox at a time, so all your projects and agents share it.
- Opening a project from a new location may need a sandbox restart. [Details](docs/projects.md#adding-a-project-to-a-running-sandbox)

## Help and docs

- [Troubleshooting](docs/troubleshooting.md): common problems, slow builds and crashes
- [Settings](docs/configuration.md): memory, CPU, GPU, accounts and more
- [Tools and databases](docs/toolchains.md): everything it can install
- [Several projects](docs/projects.md): sharing one sandbox
- [Changelog](CHANGELOG.md) and [roadmap](docs/roadmap.md)
- [All docs](docs/README.md)

Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).
