---
title: ESP32 BLE proxy
description: Flash an ESP32 with the BLE Scale Sync proxy firmware so the server reads the scale over Wi-Fi and MQTT without a Bluetooth adapter.
---

# ESP32 BLE proxy

An ESP32 near the scale relays its advertisements and GATT traffic to BLE Scale Sync over MQTT, so the server needs no Bluetooth adapter. All scale logic stays on the server. Compare it with the other transports under [Choose a transport](/guide/transports#choose-a-transport).

## Requirements

- A classic ESP32 or ESP32-S3 board from the list below. ESP32-C3 and ESP32-C6 use a different BLE stack in MicroPython and are not tested.
- A 2.4 GHz Wi-Fi network that the ESP32 and BLE Scale Sync both reach.
- An MQTT broker, or the [embedded broker](#embedded-broker) of BLE Scale Sync.
- A USB cable, and Python 3.10 or newer for the flash tools.
- Continuous mode (`runtime.continuous_mode: true` or `CONTINUOUS_MODE=true`). The ESP32 connects to the scale on its own, and only a continuous-mode app can take that connection. Without it the app warns at startup.

### Supported boards

| Board | Price | PSRAM | Notes |
| --- | --- | --- | --- |
| M5Stack Atom Echo (ESP32-PICO) | about 8 EUR | No | I2S buzzer for beep feedback |
| Generic ESP-WROOM-32 dev board | about 5 EUR | No | No display |
| ESP32-S3-DevKitC | about 12 EUR | Yes | |
| Guition ESP32-S3-4848S040 | about 25 EUR | Yes | 480x480 display with scan status and export results |

| Scale type | Examples | No-PSRAM board | PSRAM board |
| --- | --- | --- | --- |
| Broadcast (reading in the advertisement) | Mi Scale 2, Xiaomi S800 | Yes | Yes |
| GATT (needs a connection) | Yunmai, Inlife, Eufy T9120, QN / Renpho ES-CS20M | No, the connect is skipped | Yes |

A GATT connection comes from the ESP-IDF heap, which Wi-Fi and MQTT leave nearly empty on a board without PSRAM. There the firmware refuses the connect and keeps scanning.

![Guition 4848 display showing scan status and user results](../images/esp32-display.png)

## Flash the firmware {#flashing-the-firmware}

### 1. Install the host tools {#host-tools-install-once}

Clone the repository and change into `firmware/`. Every later step runs from there:

```bash
git clone https://github.com/KristianP26/ble-scale-sync.git
cd ble-scale-sync/firmware
```

For a virtual environment, create it now (`python -m venv venv`) and activate it: `source venv/bin/activate` on macOS and Linux, `source venv/Scripts/activate` in Git Bash, `venv\Scripts\Activate.ps1` in PowerShell. Then install the flash tools:

```bash
pip install -r requirements-flash.txt
```

### 2. Configure {#_1-configure}

```bash
cp config.json.example config.json
```

Edit `config.json`:

```json
{
  "board": null,
  "wifi_ssid": "MyNetwork",
  "wifi_password": "YOUR_WIFI_PASSWORD",
  "mqtt_broker": "192.168.1.100",
  "mqtt_port": 1883,
  "mqtt_user": null,
  "mqtt_password": null,
  "mqtt_tls": false,
  "mqtt_ca_file": null,
  "mqtt_tls_hostname": null,
  "display_topics": true,
  "screenshot": false,
  "device_id": "esp32-ble-proxy",
  "topic_prefix": "ble-proxy"
}
```

With `"board": null` the board is detected from the chip. Detection cannot tell a WROOM-32 from an Atom Echo, so on a WROOM-32 set `"board": "esp_wroom_32"` or pass `--board esp_wroom_32` to `flash.sh`. Other values: `atom_echo`, `esp32_s3`, `guition_4848`.

`display_topics` and `screenshot` apply to boards with a display. `display_topics` (default `true`) shows the readings and export results the server sends; `false` ignores them. `screenshot` (default `false`) lets `firmware/tools/capture_screenshot.py` request a dump of the screen. These two and `mqtt_tls` take `true` or `false` without quotes, and the ESP32 refuses to start on a quoted value. After a change, upload the file with `./flash.sh --app-only`. The serial console prints `Display topics: on, screenshot: off` at boot.

### 3. Flash {#_2-flash}

Connect the ESP32 over USB and run the script:

```bash
./flash.sh               # erase, MicroPython, libraries, app
./flash.sh --app-only    # re-upload the app only
./flash.sh --libs-only   # reinstall the MicroPython libraries only
```

The script detects the serial port. Override it with `PORT=/dev/ttyACM0 ./flash.sh`; `./flash.sh --help` lists the options.

The Guition 4848 needs a custom LVGL MicroPython build first: `cd ../drivers && ./build.sh guition_4848`, then `cp build/firmware.bin ../firmware/firmware_guition_4848.bin`, see [PORTING.md](https://github.com/KristianP26/ble-scale-sync/blob/main/PORTING.md).

On Windows, run `flash.sh` in Git Bash from [Git for Windows](https://git-scm.com/download/win), with the port from Device Manager under **Ports (COM & LPT)**: `PORT=COM3 ./flash.sh`. WSL works too once the USB device is attached with [`usbipd`](https://learn.microsoft.com/en-us/windows/wsl/connect-usb).

::: details Flash by hand from CMD or PowerShell
`esptool` and `mpremote` run on any OS. This example is for an ESP32-S3. Download the MicroPython `.bin` for your board from micropython.org first, and adjust `--chip`, the file name and `board_*.py` (see `configure_board()` in `flash.sh`):

```powershell
esptool --chip esp32s3 --port COM3 erase-flash
esptool --chip esp32s3 --port COM3 --baud 460800 write-flash 0x0 ESP32_GENERIC_S3-SPIRAM_OCT-20251209-v1.27.0.bin

mpremote connect COM3 mip install "aioble@0.6.2"
mpremote connect COM3 mip install "github:peterhinch/micropython-mqtt@70b56a7a4aaf"
mpremote connect COM3 mip install "github:peterhinch/micropython-async/v3/primitives@68b5f01e999b"

mpremote connect COM3 cp config.json :config.json
mpremote connect COM3 cp boot.py :boot.py
mpremote connect COM3 cp board.py :board.py
mpremote connect COM3 cp board_esp32_s3.py :board_esp32_s3.py
mpremote connect COM3 cp ble_bridge.py :ble_bridge.py
mpremote connect COM3 cp beep.py :beep.py
mpremote connect COM3 cp main.py :main.py
mpremote connect COM3 reset
```
:::

### 4. Verify {#_3-verify}

Open the serial console with `mpremote connect /dev/ttyUSB0 repl`. Once Wi-Fi and MQTT are up it prints:

```text
BLE-MQTT bridge ready: ble-proxy/esp32-ble-proxy
```

The status topic shows it from the broker side:

```bash
mosquitto_sub -h 192.168.1.100 -t 'ble-proxy/esp32-ble-proxy/status'   # prints: online
```

## Configure BLE Scale Sync {#configuring-ble-scale-sync}

```yaml
ble:
  handler: mqtt-proxy
  mqtt_proxy:
    broker_url: 'mqtt://192.168.1.100:1883'
    device_id: esp32-ble-proxy # must match config.json
    topic_prefix: ble-proxy # must match config.json
    # username: myuser
    # password: '${MQTT_PASSWORD}'
```

Restart BLE Scale Sync. `ble-scale-sync setup` (`npm run setup` from a clone) asks for the same values. The broker of the [MQTT exporter](/exporters#mqtt) can serve the proxy too.

`broker_url` takes `mqtts://` for TLS, which covers only the server's own connection; the [embedded broker](#embedded-broker-tls) serves TLS itself. For TLS on the ESP32's connection, set in `config.json`:

- `"mqtt_tls": true`;
- `"mqtt_ca_file"`: a CA certificate file in `firmware/`, which `flash.sh` uploads with the app. Without it the link is encrypted but the broker is not verified;
- `"mqtt_tls_hostname"`: the broker's certificate name, when `mqtt_broker` is an IP address. With a CA file and an IP address but no name, the serial console prints `MQTT TLS: mqtt_broker is an IP address, set mqtt_tls_hostname ...` and the check may fail.

### Embedded broker

Leave out `broker_url` and BLE Scale Sync starts its own broker. Point `mqtt_broker` in the ESP32 `config.json` at this machine's LAN address.

```yaml
ble:
  handler: mqtt-proxy
  mqtt_proxy:
    device_id: esp32-ble-proxy
    topic_prefix: ble-proxy
    embedded_broker_port: 1883 # default
    embedded_broker_bind: 0.0.0.0 # default, all interfaces
    username: myuser # required unless bound to loopback
    password: '${MQTT_PASSWORD}'
```

The schema rejects an embedded broker on a non-loopback address without `username` and `password`. If another broker already holds port 1883, startup fails: set `embedded_broker_port` to a free port such as `18883`, and the same `mqtt_port` in `config.json`. Allow the port through the host firewall.

The embedded broker closes a connection whose first packet is over 16 KiB or whose later packet is over 1 MiB (a scan result of 500 devices stays under 600 KiB), keeps at most 32 connections open, and expects the CONNECT packet within 15 seconds. It refuses a keep alive of 0 or over 300 seconds; the ESP32 firmware and the app use 60 seconds. A retained publish is accepted only on `<topic_prefix>/<device_id>/status` and `<topic_prefix>/<device_id>/config`; a client that retains another topic is disconnected. It logs an oversized packet, a refused connection, a failed login and a publish or subscribe outside `topic_prefix` as a warning, each at most once a minute.

### Encrypt the ESP32 connection {#embedded-broker-tls}

Without TLS the broker's login and every reading cross the network in plain text. With a certificate and its private key the embedded broker serves TLS only on `embedded_broker_port`, and a plain MQTT client is refused there. The app reaches its own broker over a loopback-only listener.

1. Create the certificate. Replace `ble-scale-sync.lan` with a name of your choice (it needs no DNS entry) and `192.168.1.100` with this machine's LAN address. The commands are tested with OpenSSL 3.

   ```bash
   mkdir broker-cert && cd broker-cert
   cat > ca.cnf <<'EOF'
   [ca]
   default_ca = c
   [c]
   database = index.txt
   new_certs_dir = .
   serial = serial
   default_md = sha256
   policy = p
   unique_subject = no
   copy_extensions = copy
   [p]
   commonName = supplied
   [req]
   distinguished_name = dn
   prompt = no
   [dn]
   CN = ble-scale-sync.lan
   [ext]
   subjectAltName = DNS:ble-scale-sync.lan,IP:192.168.1.100
   basicConstraints = critical,CA:TRUE
   EOF
   : > index.txt && echo 01 > serial
   openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
     -keyout broker.key -out broker.csr -config ca.cnf
   openssl ca -batch -selfsign -config ca.cnf -keyfile broker.key -in broker.csr \
     -out broker.pem -startdate 19600101000000Z -enddate 21001231235959Z \
     -extensions ext -notext
   chmod 600 broker.key
   ```

   The ESP32 does not know the date, so the certificate has to be valid from before 1970. The recipe starts it in 1960 and ends it in 2100, which is why `broker.key` has to stay private. If it leaks, create a new pair and flash the new `broker.pem`.

2. Set the two keys and the port in `config.yaml`, and restart BLE Scale Sync. `ble-scale-sync setup` asks for both files when the embedded broker listens on the LAN.

   ```yaml
   ble:
     handler: mqtt-proxy
     mqtt_proxy:
       embedded_broker_port: 8883 # the conventional MQTT over TLS port
       embedded_broker_tls_cert: /etc/ble-scale-sync/broker.pem # PEM, absolute or ~/
       embedded_broker_tls_key: /etc/ble-scale-sync/broker.key # PEM, no passphrase
       username: myuser
       password: '${MQTT_PASSWORD}'
   ```

3. Copy `broker.pem` into `firmware/` and set these keys in the ESP32 `config.json`, then run `./flash.sh --app-only`. `mqtt_broker` stays the IP address, and `mqtt_tls_hostname` is the DNS name from the certificate.

   ```json
   "mqtt_port": 8883,
   "mqtt_tls": true,
   "mqtt_ca_file": "broker.pem",
   "mqtt_tls_hostname": "ble-scale-sync.lan"
   ```

4. Check the log for `Embedded MQTT broker listening on 0.0.0.0:8883 (TLS, authentication enabled)`, and the certificate with `openssl s_client -connect 192.168.1.100:8883 -servername ble-scale-sync.lan`.

Set both keys or neither, and not together with `broker_url`. A missing, unreadable, encrypted or mismatched file stops startup with a message that names the file, and the broker never falls back to plain MQTT. `ble-scale-sync validate` (`npm run validate` from a clone) reads the files on the machine it runs on, so run it inside the container when the paths are container paths.

The broker re-reads both files once a day, and a renewed certificate applies to new connections without a restart. It logs the end date of the certificate at start and warns when it is less than 30 days away or past. The certificate of the recipe runs until 2100, so the warning does not fire for it.

With Docker, add `'8883:8883'` under `ports` and `./certs:/certs:ro` under `volumes` of the service, and use `/certs/...` paths. The app runs as user `node` (uid 1000), so that user must be able to read the key file.

A certificate from a public CA starts today, and the ESP32 cannot verify it. With such a certificate set `mqtt_tls: true` without `mqtt_ca_file`: the link is encrypted and the broker is not verified.

### Home Assistant add-on

In the [add-on](/guide/home-assistant-addon#bluetooth-transports), set **Bluetooth transport** to `mqtt-proxy` and pick the broker with **ESP32 proxy broker**:

- `shared` (default) uses the broker of the add-on's MQTT options, which is the Mosquitto broker add-on when MQTT auto-detection is on, even with the MQTT exporter off. Give the ESP32 its own login on that broker (a Home Assistant user, or an entry under `logins` in the Mosquitto add-on) and put it in `mqtt_user` and `mqtt_password` of `config.json`.
- `embedded` starts the broker inside the add-on. **Embedded broker username** and **Embedded broker password** are required, since it listens on the host network. The Mosquitto add-on holds ports 1883, 1884, 8883 and 8884 on the host, so set **Embedded broker port** to another one such as `18883` and the same `mqtt_port` in `config.json`. To encrypt the ESP32's connection, turn on **Embedded broker TLS**, copy `broker.pem` and `broker.key` from the [recipe](#embedded-broker-tls) into the add-on's own config folder, `/addon_configs/<slug>/` on the host (the Samba share `addon_configs` shows it). The add-on reads it read-only. The options default to those two file names; enter other names if you used them.

`mqtt_broker` in `config.json` is the Home Assistant host's IP address for the Mosquitto add-on and for `embedded`, or the broker's own address when you set one by hand. **ESP32 proxy device ID** and **ESP32 proxy topic prefix** must match `device_id` and `topic_prefix`.

### Docker {#docker-deployment}

The container needs no host network, D-Bus mount or `NET_ADMIN`. Use the repository's `docker-compose.mqtt-proxy.yml`:

```bash
docker compose -f docker-compose.mqtt-proxy.yml up -d
```

With the embedded broker, publish its port: add `ports: ['1883:1883']` to the service.

## Behavior {#how-it-works}

```text
Scale --BLE--> ESP32 --MQTT--> broker --MQTT--> BLE Scale Sync
```

The ESP32 scans in a loop and publishes what it sees to `scan/results`. An ESP32-S3 scans without pause and publishes every 2 s. A classic ESP32 scans for 5 s (WROOM-32) or 8 s (Atom Echo), publishes, and waits 5 s, so results arrive every 10 to 13 s. On these shared-radio boards BLE is switched off after each scan so Wi-Fi can recover. The firmware beeps when it sees a scale the server has told it about.

A broadcast scale, such as the Xiaomi Mi Scale 2, is read from its advertisements and never connected, even when it also offers a GATT service. The server learns which scales are broadcast scales while it runs and forgets them on restart. After a restart the ESP32 can try one connection to a known scale (from `ble.scale_mac` or an earlier reading) before an advertisement identifies it. A scale that accepts the connection is dropped as soon as its characteristics identify it. A scale that never accepts one, such as the Silvergear 108 or the `AAA00x` scales, holds the ESP32 for up to about 30 s with scanning paused, and the first weigh-in after a restart can be lost. If every scale on the proxy is a broadcast scale, set `auto_connect: false` under `mqtt_proxy`.

A GATT scale is connected by the ESP32 itself the moment it sees a known scale's MAC (`auto_connect`, on by default). The ESP32 reports the characteristics, the server subscribes and writes the commands the scale needs, readings arrive as notifications, and the server sends `disconnect` when the reading is complete. With `auto_connect: false` the server sends `connect` instead, which adds an MQTT round trip that a fast-sleeping scale can miss. If the scale is still on afterwards, see [When a session ends](/guide/transports#when-a-session-ends).

The ESP32 forwards the notifications of each characteristic in the order they arrive. If publishing to MQTT stalls, it holds up to 16 notifications per characteristic, then drops the oldest and prints `Notify ...: queue full, ...` on the serial console.

Commands from the server wait in a queue of at most 32 commands and 4 KB of payload. A command beyond that is dropped, and the serial console prints `Command queue limit reached ...` and, once the queue is empty again, `Command queue drained, ...`.

The firmware ends a GATT session and resumes scanning when the link is down, when the server has not engaged within 20 s, or after 3 minutes. It prints `GATT session guard: ...` on the serial console.

The ESP32 ignores a retained message on every topic except `config`, so a retained command is not replayed after each reconnect. A message it cannot handle is dropped with `MQTT message dropped: ...` on the serial console, and the connection to the broker stays up.

The server ignores retained copies of every topic except `status`, and drops messages that are not what the firmware sends: invalid JSON, the wrong shape, or an address that is not a MAC. It logs the first such message each minute.

## MQTT topics

All topics start with `{topic_prefix}/{device_id}/` (default `ble-proxy/esp32-ble-proxy/`).

| Topic | Direction | Payload |
| --- | --- | --- |
| `status` | ESP32 -> Server | `"online"` / `"offline"` (retained, LWT) |
| `error` | ESP32 -> Server | JSON with `op` (connect, auto-connect, scan, subscribe, write, read, command), `message` and, where it applies, `address` / `uuid` |
| `scan/results` | ESP32 -> Server | JSON array of discovered devices |
| `config` | Server -> ESP32 | Retained JSON: `scales` (MACs, without a scale held back by `runtime.no_reading_rescan_delay`), `users`, `passive` (MACs read from advertisements, never connected), `autoConnect` (`false` disables the autonomous connect), `lazy_notify` (`true`: enable a notification only on `subscribe/{uuid}`) |
| `beep` | Server -> ESP32 | Empty, or JSON with `freq` (20 to 4000 Hz), `duration` (1 to 500 ms), `repeat` (1 to 3); values outside are clamped |
| `display/reading` | Server -> ESP32 | Display boards, unless `display_topics` is `false`: JSON with user slug, name, weight (0 to 1000), impedance and exporter list. Text is cut to 40 characters without `#`, lists to 16 rows. A bad payload is answered on `error` |
| `display/result` | Server -> ESP32 | Display boards, unless `display_topics` is `false`: JSON with user slug, name, weight and per-exporter results, cut like `display/reading` |
| `connect` | Server -> ESP32 | JSON with `address` and `addr_type` |
| `connected` | ESP32 -> Server | JSON with `address`, the discovered `chars` (uuid and properties), and `autonomous: true` when the ESP32 connected on its own |
| `disconnect` | Server -> ESP32 | Any payload |
| `disconnected` | ESP32 -> Server | Empty |
| `subscribe/{uuid}` | Server -> ESP32 | Empty; enables the notification on that characteristic (with `lazy_notify`) |
| `notify/{uuid}` | ESP32 -> Server | Raw bytes of a notification |
| `write/{uuid}` | Server -> ESP32 | Raw bytes to write |
| `read/{uuid}` | Server -> ESP32 | Empty; triggers a read |
| `read/{uuid}/response` | ESP32 -> Server | Raw bytes read |
| `screenshot` | Server -> ESP32 | Display boards with `"screenshot": true`: request a framebuffer dump. Refused (an `error` with `op: "screenshot"`) during a BLE connection |
| `screenshot/info`, `screenshot/{n}`, `screenshot/done` | ESP32 -> Server | Display size and format, the RGB565 framebuffer in numbered chunks, then the chunk count |

The firmware files are described in [`firmware/`](https://github.com/KristianP26/ble-scale-sync/tree/main/firmware) in the repository.

## Troubleshooting

### Unlock write every 3 s, then "GATT session cap exceeded" after 90 s

The ESP32 connected to a broadcast scale such as the Mi Scale 2. The server drops the connection, logs `Autonomous connect to Xiaomi Mi Scale 2 (...) ignored: this scale is read from its advertisements, not over GATT` and tells the ESP32 to stop connecting to it; after a restart this can happen once more (see [Behavior](#how-it-works)). If it repeats on every weigh-in, [flash the current firmware](#flashing-the-firmware). If every scale on the proxy is a broadcast scale, set `auto_connect: false` under `mqtt_proxy`.

### ESP32 shows "online" but scans find nothing

Move the ESP32 closer to the scale: small boards such as the Atom Echo have a short range. Some scales advertise only while the display is lit, so step on the scale during a scan. The first scan after boot can time out after 30 s while the ESP32 joins Wi-Fi; later scans arrive at the normal interval.

### `MemoryError` or a refused GATT connect on a board without PSRAM {#gatt-connect-times-out-or-the-esp32-reboots-classic-esp32-no-psram}

A board without PSRAM has little heap left once Wi-Fi and MQTT run. The serial console prints the ESP-IDF heap before each connect, and a refused connect looks like this:

```text
IDF heap too low for GATT connect: free=<bytes> largest=<bytes> (#139); use an ESP32-S3 / PSRAM board for GATT-connect scales
```

A small `largest` means the board is out of RAM: use a PSRAM board for GATT scales. A healthy `largest` with a connect timeout points at radio contention; move the board closer to the scale. For a `MemoryError` during scans, lower `SCAN_DURATION_MS` in the board's `board_*.py` so a scan collects fewer devices.

### A GATT scale is never read {#a-gatt-only-scale-never-connects-with-auto-connect}

- Set `ble.scale_mac`. The ESP32 connects only to MACs the server has sent it, and without one the server falls back to a slower host-initiated connect after a few scan cycles.
- Run the server in continuous mode. If the server does not engage with a session, the firmware ends it after 20 s (`GATT session guard: ...`) and the reading is lost.
- If the serial console logs `GATT connect attempt ... failed ... TimeoutError` on every weigh-in, [flash the current firmware](#flashing-the-firmware): it retries a timed-out connect once with the other address type, which a scale with a random address needs.
- If the scale shows its result but the session ends with `GATT reading timeout for ...` or `GATT session cap exceeded for ...`, [flash the current firmware](#flashing-the-firmware) (`./flash.sh --app-only` is enough): it forwards every notification of a burst, and some scales send their result as several in a row.
