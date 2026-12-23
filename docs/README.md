# Documentation

Start with the [README](../README.md). Version history is in the [changelog](../CHANGELOG.md).

## For users

| Doc                                      | What it covers                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| [install.md](install.md)                 | Requirements, just me or everyone, options, updating, rolling back, uninstall |
| [commands.md](commands.md)               | Every command and option, the menu, sessions and attaching                    |
| [configuration.md](configuration.md)     | Settings and their defaults, project files, paths, network, accounts, hooks   |
| [projects.md](projects.md)               | Project roots, several projects in one sandbox, adding folders while it runs  |
| [toolchains.md](toolchains.md)           | Languages, apps and tools, databases, agents                                  |
| [accounts.md](accounts.md)               | Service sign-ins for sandboxes: Epic, Steam, Unity, signing and store keys    |
| [agent-accounts.md](agent-accounts.md)   | Several logins at once: your saved Claude ones, claude-personal, codex-work   |
| [agents-web.md](agents-web.md)           | Perplexity (API, Computer), the Comet browser and browser-driving MCP servers |
| [game-engines.md](game-engines.md)       | Unreal engines and Godot                                                      |
| [mixamo.md](mixamo.md)                 | Mixamo characters and animations into Unreal, and the downloads folder        |
| [unity.md](unity.md)                     | Unity editors, licence and sign-in, Asset Store, the Unity CLI and MCP        |
| [steam.md](steam.md)                     | SteamCMD, games and servers, Workshop, builds and the Steam client           |
| [fivem.md](fivem.md)                     | FiveM / RedM server development (coming)                                      |
| [security.md](security.md)               | How your PC is protected, secrets, git access, sharing with other users       |
| [web-ui.md](web-ui.md)                   | The web UI (beta): what it shows, remote access and how it is protected       |
| [vpn.md](vpn.md)                         | Sending the sandbox through a VPN (alpha), with a kill switch                 |
| [troubleshooting.md](troubleshooting.md) | Common problems, what doctor checks, heavy load, crash reports                |
| [roadmap.md](roadmap.md)                 | What is still open, and what needs a test on a real PC                        |

## For contributors

| Doc                                                      | What it covers                                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [development.md](development.md)                         | Building, testing, releasing, signing                                             |
| [backlog.md](backlog.md)                                 | What to improve next: test speed, dead processes, tokens, known weak spots        |
| [../CONTRIBUTING.md](../CONTRIBUTING.md)                 | How to send a change                                                              |
| [../CLAUDE.md](../CLAUDE.md)                             | Code layout, coding standard, hard rules                                          |
| [design/shared-core.md](design/shared-core.md)           | One core for the CLI, the menu and the web UI: how a feature is written and drawn |
| [design/web-ui-standard.md](design/web-ui-standard.md)   | How every web page looks, the Page hints, checking with screenshots               |
| [design/parallel-boot.md](design/parallel-boot.md)       | The parallel boot: task graph, download and install pools, background Visual Studio |
| [design/engines.md](design/engines.md)                   | Sandbox engines and storage: contained storage, the HCS engine, the go/no-go test |
| [design/remote-access.md](design/remote-access.md)       | Remote access to the web UI: other Windows users and phones                       |
| [design/hcs-live-folders.md](design/hcs-live-folders.md) | Adding folders to a running sandbox through HCS, and its test plan                |
| [design/roadmap-tasks.md](design/roadmap-tasks.md)       | Task specs for open roadmap items                                                 |
| [design/gamedev-platforms.md](design/gamedev-platforms.md) | Game and modding development with saved service sign-ins                       |
| [security-review-2026-10.md](security-review-2026-10.md) | The October 2026 security review and its findings                                 |
