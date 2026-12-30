<p align="center">
  <img src="assets/icon.png" width="170" alt="HDR Auto Pilot">
</p>

<h1 align="center">HDR Auto Pilot</h1>

<p align="center">
  <strong>HDR compatibility detection and automatic switching for Steam Game Mode.</strong>
</p>

<p align="center">
  HDR Info Badges ·
  <a href="https://www.pcgamingwiki.com/">PCGamingWiki</a> +
  <a href="https://store.steampowered.com/curator/33286359/">Steam HDR Curator</a> ·
  Automatic HDR switching · HDR state restore · Per-game overrides
</p>

---

## About

**HDR Auto Pilot** is a Decky Loader plugin that automatically configures HDR for Steam and Non-Steam games on Linux. It uses compatibility information from PCGamingWiki and Steam HDR Curator rather than analyzing the video output of a game.

HDR Auto Pilot is currently **not distributed through the official Decky Plugin Store**.

---

## Features

- Automatic HDR switching at game launch
- Optional HDR state restore after game exit
- HDR info badges on game detail pages and the Home and Library screens
- Support for installed and non-installed Steam games and Non-Steam shortcuts
- Per-game overrides
- Background loading of HDR compatibility information
- Automatic detection of newly added games
- Persistent local cache with manual refresh

---

## Requirements

- Linux-based Steam Game Mode system
- Steam
- Decky Loader
- Gamescope
- HDR-capable display
- Working HDR output in the host system

HDR Auto Pilot controls the HDR state exposed by the Steam / Gamescope environment.

It does **not** convert SDR games into HDR.

### Platform compatibility

| Platform | Gamescope / Game Mode | HDR Auto Pilot status |
| --- | --- | --- |
| **Bazzite** | Yes | **Verified** |
| **SteamOS** | Yes | **Supported target platform** |
| **CachyOS Game Mode** | Available | Expected to work, not yet tested |
| **ChimeraOS** | Yes | Expected to work, not yet tested |
| **Nobara Steam/Game Mode** | Available | Expected to work, not yet tested |

The plugin contains no Bazzite-specific user paths, fixed user IDs, or fixed Gamescope session names. Runtime Gamescope sessions are detected dynamically.

Windows and macOS are not supported.

---

## HDR Info Badges

| Status | Meaning | Auto Pilot default |
| --- | --- | --- |
| **HDR** | Native HDR support detected | HDR ON |
| **No HDR** | No native HDR support detected | HDR OFF |
| **Workaround** | HDR is available through a known workaround | HDR OFF |
| **No data** | No reliable HDR information is available | HDR OFF |

### Library Mini Badges

Mini badges show HDR compatibility on game covers in the Steam Library.

<p align="center">
  <img src="assets/screenshots/Library_MiniBadges.jpg" width="900" alt="HDR Auto Pilot mini badges in the Steam library">
</p>

### Home Mini Badges

The same compact badges appear on game covers on the Steam Home screen.

### Game Detail Badges

Game detail pages display a larger badge with more detailed HDR information.

For **installed games**, the badge includes an override switch:

<table>
<tr>
<td width="50%"><strong>HDR</strong><br><img src="assets/screenshots/Game_Installed_HDR.jpg" alt="Installed game with HDR"></td>
<td width="50%"><strong>No HDR</strong><br><img src="assets/screenshots/Game_Installed_NoHDR.jpg" alt="Installed game without HDR"></td>
</tr>
<tr>
<td width="50%"><strong>Workaround</strong><br><img src="assets/screenshots/Game_Installed_Workaround.jpg" alt="Installed game with HDR workaround"></td>
<td width="50%"><strong>No data</strong><br><img src="assets/screenshots/Game_Installed_NoData.jpg" alt="Installed game with no HDR data"></td>
</tr>
</table>

For **non-installed games**, the badge displays the same compatibility information without the override switch:

<table>
<tr>
<td width="50%"><strong>HDR</strong><br><img src="assets/screenshots/Game_NotInstalled_HDR.jpg" alt="Non-installed game with HDR"></td>
<td width="50%"><strong>No HDR</strong><br><img src="assets/screenshots/Game_NotInstalled_NoHDR.jpg" alt="Non-installed game without HDR"></td>
</tr>
<tr>
<td width="50%"><strong>Workaround</strong><br><img src="assets/screenshots/Game_NotInstalled_Workaround.jpg" alt="Non-installed game with HDR workaround"></td>
<td width="50%"><strong>No data</strong><br><img src="assets/screenshots/Game_NotInstalled_NoData.jpg" alt="Non-installed game with no HDR data"></td>
</tr>
</table>

The detail badge also identifies the source of the HDR information.

---

## Automatic HDR switching

HDR Auto Pilot uses cached HDR information to configure HDR before launching a game.

<pre>
Game launch
        ↓
Read cached HDR result
        ↓
Apply per-game override
        ↓
Remember previous HDR state
        ↓
Set global HDR state
        ↓
Launch game
        ↓
Game exits
        ↓
Restore previous HDR state (if enabled)
</pre>

**Game launches do not wait for network requests.**

---

## Per-Game Override

For installed games, the **Override** switch appears next to the HDR info badge.

The override option reverses the automatic HDR decision for that game.

| Default setting | With override |
| --- | --- |
| Enable HDR | Launch in SDR |
| Disable HDR | Launch with HDR enabled |

The override changes the HDR setting without changing the compatibility information shown on the badge.

<p align="center">
  <img src="assets/screenshots/Game_Installed_Workaround_Override.jpg" width="700" alt="Per-game HDR Override">
</p>

The override option is useful for:

- HDR mods
- RenoDX profiles
- Community HDR patches
- Injectors
- Incomplete compatibility metadata
- Manually configured HDR workarounds

For **Workaround** results, HDR remains disabled by default because HDR Auto Pilot cannot know whether the required modification is actually installed.

---

## Plugin settings

- Enable or disable automatic HDR switching
- Restore the previous HDR state after game exit
- Enable or disable mini badges
- Separate visibility settings for Home and Library mini badges
- Refresh cached HDR compatibility information

Game detail badges and per-game overrides remain available when mini badges are disabled. All settings and overrides are saved locally.

<p align="center">
  <img src="assets/screenshots/Plugin_Settings_0418.jpg" width="700" alt="HDR Auto Pilot settings">
</p>

---

## Data sources and caching

### PCGamingWiki

[PCGamingWiki](https://www.pcgamingwiki.com/) is the primary HDR compatibility source.

HDR Auto Pilot resolves Steam AppIDs to matching PCGamingWiki pages and classifies games according to their HDR compatibility.

If PCGamingWiki's direct AppID redirect fails, HDR Auto Pilot can fall back to Steam game metadata and PCGamingWiki's MediaWiki search API.

The fallback search prefers exact title matches, followed by pages mentioning the Steam AppID and sufficiently similar titles. Title-based matches are not currently AppID-verified.

For Non-Steam games, HDR Auto Pilot searches by title because these games have no public Steam AppID. Only exact matches after title normalization are accepted. Missing or ambiguous matches are marked as **No data**.

### Steam HDR Curator

[Steam HDR Curator](https://store.steampowered.com/curator/33286359/) is used as an additional source when PCGamingWiki reports:

- No HDR
- No data
- Workaround

Curator entries can identify native HDR support or known HDR workarounds.

A result already identified as native HDR by PCGamingWiki is never downgraded.

**Windows Auto HDR entries are intentionally not treated as native HDR support.**

### Local cache and library preload

Compatibility results are stored locally to avoid unnecessary repeated requests.

HDR Auto Pilot preloads HDR compatibility information for the Steam game library in the background. Game launches can also read valid entries directly from the persistent local cache before the background preload reaches them, so launch decisions remain available without a live network request.

A notification appears when HDR information is being downloaded.

Newly added games are detected automatically and added to the background loading queue. Existing entries are not scanned again.

Steam HDR Curator information is stored in a separate persistent cache and refreshed periodically.

---

## Known limitations

- Reloading the plugin or restarting Steam while a game is running may require manually restoring HDR.
- Delayed Steam operations or rapid manual HDR changes may occasionally result in an unexpected HDR state.

---

## Privacy

HDR Auto Pilot:

- Requires no account
- Collects no personal information
- Contains no analytics
- Contains no telemetry

Network access is used only to retrieve HDR compatibility metadata.

---

## Project structure

Simplified overview:

<pre>
hdr-auto-pilot/
├── assets/
│   ├── icon.png
│   └── screenshots/
├── src/
│   └── index.tsx
├── main.py
├── pcgw_helper.py
├── plugin.json
├── package.json
└── README.md
</pre>

### Frontend

The TypeScript/React frontend handles:

- Game detail badges
- Home and Library mini badges
- Per-game overrides
- Plugin settings
- Controller navigation
- Game launch detection
- HDR switching
- HDR state restore

### Backend

The Python backend handles:

- Persistent settings
- PCGamingWiki resolution
- Compatibility caching
- Steam HDR Curator caching
- Source fallback logic

### PCGamingWiki helper

`pcgw_helper.py` performs isolated PCGamingWiki resolution in a sanitized Python environment.

---

## Installation

### Step 1: Install Decky Loader

Decky Loader is a free plugin manager that integrates directly into Steam Game Mode. If Decky Loader is already installed, skip to Step 2.

#### SteamOS / Steam Deck

1. Open the Steam menu, select **Power**, and switch to Desktop Mode.
2. Open a web browser and download the [official Decky Loader installer](https://github.com/SteamDeckHomebrew/decky-installer/releases/latest/download/decky_installer.desktop).
3. Move the downloaded installer to your desktop and double-click it.
4. Follow the installer instructions and choose the latest stable release.
5. Return to Game Mode using the desktop shortcut.
6. Open the Quick Access Menu (the three-dot button on Steam Deck). A plug icon should now appear for Decky Loader.

#### Bazzite

1. Switch to Desktop Mode.
2. Open the terminal application and enter:

   ```bash
   ujust setup-decky
   ```

3. Follow the installation instructions and return to Game Mode.
4. Open the Quick Access Menu and select the Decky Loader plug icon.

For additional help, see the [official Decky Loader documentation](https://github.com/SteamDeckHomebrew/decky-loader) or the [Bazzite documentation](https://docs.bazzite.gg/Installing_and_Managing_Software/ujust/).

### Step 2: Install HDR Auto Pilot

1. In Desktop Mode, download the latest HDR Auto Pilot release ZIP and save it in your Downloads folder.
2. Return to Game Mode and open Decky Loader through the Quick Access Menu.
3. Open Decky Loader settings using the gear icon and enable **Developer mode**.
4. Open the **Developer** section in Decky Loader.
5. Next to **Install Plugin from ZIP File**, select **Browse**.
6. Select the downloaded HDR Auto Pilot ZIP file without extracting it and install the plugin.
7. Open HDR Auto Pilot from the Decky Loader plugin list.

---

## Credits

HDR compatibility information is provided by:

- [PCGamingWiki](https://www.pcgamingwiki.com/)
- [Steam HDR Curator](https://store.steampowered.com/curator/33286359/)

Built for [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader) using the official Decky plugin template.

---

## License

See [LICENSE](LICENSE).
