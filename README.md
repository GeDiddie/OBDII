# Multi-mode Bus Scantool (ELM327)

Tools for Bluetooth (serial COM) and Wi-Fi (TCP) ELM327 dongles:

1. **Web UI** – multi-mode scantool with discovery, live decode, self-heal, fault translation  
2. **Probe** – check if firmware supports J1939 commands  
3. **DM1 CLI** – terminal active-fault reader  

Validated on this PC with a Bluetooth dongle on **COM4 @ 38400**, identity **ELM327 v1.5** (J1939 commands accepted). The same AT command session also runs over a Wi-Fi ELM327 TCP socket.

## Setup

```powershell
cd "C:\Users\jarre\OneDrive\Documents\OBDII"
npm install
```

## Web UI (recommended)

```powershell
npm start
```

Opens **http://127.0.0.1:8787**. Pick a **bus mode** and an **adapter link** (Serial / Bluetooth or Wi-Fi TCP):

| Mode | Connector path | What it does |
|------|----------------|--------------|
| **Raw discovery** | Any adapter | Open-bus sniff; catalogs CAN IDs/PGNs and marks what can be translated; suggests mode switches |
| **9-pin J1939** | Deutsch 9-pin → 16-pin OBD | Cummins/HD DM1 (SPN/FMI) + common engine PGNs (default) |
| **OBD-II** | Vehicle 16-pin OBD-II | Polls Mode 01 live PIDs + Mode 03 emission DTCs |
| **10-pin CAN** | SmartCraft / 10-pin → OBD adapter | CAN sniff + classify; decodes only known J1939-like layouts (not full proprietary SmartCraft) |
| **NMEA 2000** | N2K backbone via CAN pin adapter | Software decode of common N2K PGNs **if** the dongle is electrically on that CAN bus |

Also:

- auto-detects the best Bluetooth COM port (prefers COM4-style outgoing links; skips local BT placeholders)
- connects to a Wi-Fi ELM327 over raw TCP (common presets `192.168.0.10:35000` and `192.168.0.10:23`, or a custom host and port)
- auto-tries bauds on serial, and mode-appropriate ELM protocols on either link
- **self-heals** stalls (restart monitor / drop filter / flip protocol / full reconnect on the same link)
- translates J1939 SPN/FMI (and basic OBD DTCs) into severity, causes, and fix steps

### Wi-Fi ELM327

1. Power the adapter from the vehicle port (or 12 V). Its LED should be on.
2. On the Windows PC, **join the adapter's own Wi-Fi** (often named `OBDII`, `WiFi_OBD`, `V-LINK`, or `WIFI ELM327`). This is not your home router. Many clones use a password printed on the adapter, or `12345678`.
3. Start the UI (`npm start`) and choose **Wi-Fi (TCP)**.
4. Use a preset or type the address. Most clones are **192.168.0.10** port **35000**. Some use port **23**.
5. Click the preset or **Connect**. The link panel shows `TCP` instead of a baud rate. If the socket cannot be opened, the status text reminds you to join that Wi-Fi network.

Bluetooth serial auto-detect is unchanged: leave the link on **Serial / Bluetooth** and it still picks the outgoing COM port.

Prefer Wi-Fi from the command line (the UI opens already aimed at that adapter):

```powershell
$env:OBD_TCP = "192.168.0.10:35000"
npm start
```

```powershell
npm start -- --tcp 192.168.0.10:35000 --mode obdii
```

### Hardware truth (important)

- Passive pin adapters only remap **power / GND / CAN-H / CAN-L**.
- The ELM speaks **AT commands + CAN/ISO frames**, not NMEA 0183 sentences.
- **NMEA 2000 mode is not an NMEA→ELM gateway.** It sniffs 29-bit CAN and decodes PGNs in software when the adapter presents that bus on the dongle pins.
- **Mercury SmartCraft** proprietary protocols are **not** fully claimed; 10-pin mode catalogs traffic and decodes only known layouts.

Optional preferred port / mode:

```powershell
$env:OBD_PORT = "COM4"
$env:BUS_MODE = "discovery"   # discovery | j1939-9pin | obdii | can-10pin | nmea2000
npm start
```

```powershell
npm start -- --mode nmea2000 --obd-port COM4
```

Optional cloud AI enrichment (still works offline without this):

```powershell
$env:OPENAI_API_KEY = "sk-..."
# optional:
# $env:OPENAI_MODEL = "gpt-4o-mini"
# $env:OPENAI_BASE_URL = "https://api.openai.com/v1"
npm start
```

Other flags:

```powershell
npm start -- --port 8787
npm start -- --no-open
npm start -- --obd-port COM4
npm start -- --tcp 192.168.0.10:35000
npm start -- --mode j1939-9pin
```

### API / WebSocket

| Endpoint | Purpose |
|----------|---------|
| `GET /api/health` | version, mode list, LLM flag |
| `GET /api/state` | full scanner state |
| `GET /api/modes` | mode catalog + active mode |
| `POST /api/mode` | `{ "mode": "discovery" }` switch + reconnect |
| `GET /api/transports` | serial vs Wi-Fi, plus Wi-Fi presets |
| `POST /api/connect` | serial `{ "port": "COM4" }` or Wi-Fi `{ "transport": "tcp", "host": "192.168.0.10", "tcpPort": 35000 }` |
| `POST /api/disconnect` | stop session |
| WS `/ws` | live `state` / `log` / `dm1` / `advice`; send `set-mode`, `connect`, `disconnect` |

Wi-Fi connect body also accepts `{ "tcp": "192.168.0.10:35000" }`. A body with only `"port": "COM4"` stays on Bluetooth serial.

## 1) List COM ports

```powershell
npm run ports
```

Use the **outgoing** Bluetooth serial port (the one with a device VID/PID).  
On this laptop that was **COM4** (COM3 was only a local placeholder).

## 2) Probe dongle for J1939 firmware support

Power the dongle from a car OBD-II port (no Cummins adapter required for this test):

```powershell
npm run probe -- --port COM4
npm run probe -- --port COM4 --all-bauds
npm run probe -- --tcp 192.168.0.10:35000
npm run probe -- --host 192.168.0.10 --tcp-port 23
```

`--tcp` skips baud scanning (the Wi-Fi module bridges to the ELM UART itself). Join the dongle Wi-Fi before probing. Do not pass `--port` and `--tcp` together.

| Verdict | Meaning |
|--------|---------|
| **PASS** | Firmware accepted `ATSP A` / `ATSP B` |
| **FAIL** | No link, or `?` on J1939 protocol commands |

## 3) Read active faults (DM1 CLI)

Needs:

- J1939-capable dongle (probe PASS)
- 9-pin Deutsch → 16-pin OBD adapter
- Cummins diagnostic port + ECM awake (ignition/power)

```powershell
npm run dm1 -- --port COM4
npm run dm1 -- --tcp 192.168.0.10:35000 --protocol A --seconds 30
npm run dm1 -- --port COM4 --protocol A --seconds 30
npm run dm1 -- --port COM4 --protocol B
npm run dm1 -- --port COM4 --protocol auto
npm run dm1 -- --port COM4 --raw
npm run dm1 -- --port COM4 --no-filter
```

### Protocol choice

| Flag | Bus speed | Typical connector |
|------|-----------|-------------------|
| `--protocol A` | 250 kbit | older/black 9-pin |
| `--protocol B` | 500 kbit | newer/green 9-pin |
| `--protocol auto` | tries A then B | unknown |

### What you should see

DM1 (PGN **65226 / 0xFECA**) includes:

- lamp status (MIL / red stop / amber / protect)
- each active fault as **SPN + FMI + occurrence count**

Example:

```text
--- DM1 SA=0x00 via single-frame ---
Lamps: MIL=off, RedStop=off, Amber=on, Protect=off
Active faults (1):
  • SPN 110 (Engine coolant temperature) | FMI 3 (Voltage above normal / shorted high) | Occurrences 1
```

If no active faults, DM1 may still appear with an empty DTC list.

## Unit tests

```powershell
npm test
```

Runs DM1 parser tests, multi-mode helpers (bus modes, discovery classify, J1939 live, NMEA PGN, OBD Mode 01/03), and Wi-Fi/TCP transport plus API tests against a local mock ELM327.

## Troubleshooting

| Symptom | Try |
|--------|-----|
| No COM ports | Pair BT dongle; use outgoing COM. Or switch the UI to Wi-Fi (TCP) |
| Wi-Fi adapter unreachable | Join the dongle Wi-Fi (not the home router), confirm the LED is on, try `192.168.0.10:35000` then `:23` |
| TCP connects but no ELM answer | Power-cycle the adapter; confirm it is a raw-TCP ELM327, not BLE-only |
| Probe timeout | Wrong COM, dongle unpowered, try other bauds. On Wi-Fi, confirm you are associated to its network |
| UI says Linked, then times out | Bluetooth SPP can take about 12s to open and reset. Link and setup have separate time budgets, and a successful link is not reset a second time |
| DM1: no frames | Adapter/pinout, ignition ON, try protocol A/B, UI self-heal, or CLI `--no-filter --raw` |
| Frames but no DM1 | UI drops filter automatically; confirm engine has active fault / broadcasts DM1 |
| Multi-fault only partial | BAM reassembly is included; use CLI `--raw` to inspect TP.CM/TP.DT |
| UI won't open serial | Close other OBD apps holding the COM port. Wi-Fi does not use a COM port |
| N2K shows nothing | Confirm adapter puts **CAN-H/L** on the N2K backbone; ELM is not a certified N2K gateway |
| 10-pin / SmartCraft opaque | Expected for proprietary frames — use discovery catalog; only known PGNs decode |
| OBD-II no PIDs | Ignition ON, protocol auto (`0`) or ISO15765; some ECUs need engine running |

## Project layout

```text
server.js                 # Express + WebSocket UI backend
public/                   # HTML/CSS/JS dashboard (mode toggle, discovery, live)
probe-j1939.js            # firmware J1939 capability probe
read-dm1.js               # CLI active fault monitor
lib/elm-session.js        # serial + Wi-Fi TCP ELM sessions
lib/dm1.js                # DM1 + BAM parsers
lib/bus-modes.js          # mode catalog + ELM strategy flags
lib/discovery.js          # raw ID catalog + translate options
lib/j1939-pgn.js          # J1939 live PGN decode
lib/nmea2000.js           # NMEA 2000 PGN decode (CAN sniff path)
lib/obd-mode.js           # OBD Mode 01/03 helpers
lib/scanner-service.js    # multi-mode auto-connect + self-heal
lib/fault-advisor.js      # SPN/FMI → actionable steps (+ optional LLM)
test/                     # unit tests
```
