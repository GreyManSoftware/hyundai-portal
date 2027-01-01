# Hyundai Portal

A self-hosted dashboard for one Hyundai and one household. Run it in Docker, open it on your computer or phone, and keep the history on your own server.

**Unofficial community software.** Developed against a UK IONIQ 5 N using the [Hyundai Kia Connect API client](https://github.com/Hyundai-Kia-Connect/hyundai_kia_connect_api). Other cars, accounts and markets may behave differently. Hyundai does not sponsor or support this project.

## What you get

- Battery percentage, range, charging time, 12 V history, vehicle health, charge limits and AC charging speed (100%, 90% or 60%).
- Trips, estimated journey efficiency, cost per journey and estimated cost to charge. Set your electricity price in pence per kWh under **Settings**.
- Location samples on each status read, trip summaries, battery graphs with charging periods and holiday mode.
- Optional automatic door locking at saved places during scheduled windows.
- Locking, climate profiles, charging, battery conditioning and other controls where supported. Surround View includes a capture gallery and a pannable viewer.
- Search for the UK 2025 IONIQ 5 N owner's manual. Check the model and year before using it.
- The dashboard follows Hyundai's image for the linked vehicle, including trim and exterior colour where supplied. **Settings → Vehicle image** lets you change the displayed paint or restore Automatic. This affects only the portal.

## Quick start with Docker Compose

Use Docker with Compose v2 and Linux containers. The downloadable image targets **linux/amd64**.

1. Download **[setup.zip](https://github.com/GreyManSoftware/hyundai-portal/releases/latest/download/setup.zip)**, unzip it into a new directory and open a terminal there.
2. Copy `.env.example` to `.env`. Set `PORTAL_PASSCODE` to a unique password of at least 12 characters. Keep `PORTAL_FAKE=1` for the first run. No vehicle credentials are needed for the demo.
3. Run `docker compose up -d`. Compose pulls the versioned public image from `ghcr.io/greymansoftware/hyundai-portal`.

Open [localhost:8089](http://127.0.0.1:8089) and sign in with your portal password. Demo mode uses a simulated vehicle. The map, fonts, charts and manual search use external services.

### Try a temporary demo without Compose

In a POSIX shell, set `PORTAL_PASSCODE` in your environment first. This command removes the demo container and its temporary data when you stop it.

```sh
docker run --rm -p 127.0.0.1:8089:8089 -e PORTAL_FAKE=1 -e PORTAL_PASSCODE ghcr.io/greymansoftware/hyundai-portal:latest
```

### Install without registry access

Download **hyundai-portal-amd64.tar.gz** alongside **setup.zip** from the [same release](https://github.com/GreyManSoftware/hyundai-portal/releases/latest). Verify both files against SHA256SUMS. Complete steps 1 and 2 above. In the directory containing your Compose file and compressed image, run the following commands.

```sh
docker load -i hyundai-portal-amd64.tar.gz
docker compose up -d --pull never
```

### Build from source instead

```sh
git clone https://github.com/GreyManSoftware/hyundai-portal.git
cd hyundai-portal
cp .env.example .env
# Set PORTAL_PASSCODE in .env before starting.
docker compose up -d --build
```

## Connect your own vehicle

Read the risks below before connecting. In your local `.env` file, set the following values and run `docker compose up -d --force-recreate`. Keep secrets out of screenshots and bug reports.

| Setting | Purpose |
| --- | --- |
| `PORTAL_FAKE=0` | Enable live access using the European connector. |
| `HYUNDAI_USERNAME`, `HYUNDAI_PASSWORD` | Your own Hyundai login. Single-quote values containing `$` or `#`. |
| `HYUNDAI_PIN` | Remote-control PIN if required by your account. |
| `HYUNDAI_VIN` | Required when multiple cars are listed. Specify the VIN before first use for a stable selection. |
| `PORTAL_CAPACITY_KWH` | Battery capacity used for estimates. Defaults to 84 kWh. |
| `PORTAL_TIMEZONE` | IANA time zone for daily counters and trips. Defaults to Europe/London. |
| `PORTAL_SOFT_LIMIT` | Starting daily API call budget. Defaults to 150 until overridden in Settings. |

**Settings → Daily call budget** sets the portal’s own limit. A routine status check counts as four estimated calls including the token check. Half-hourly checks throughout a day use about 192 calls. Allow extra for login, trips and commands. When the budget is reached, the portal pauses background checks and scheduled locking. The counter resets at midnight in the configured time zone. Raising the limit above current usage resumes overdue checks. Hyundai can apply its own limits independently.

In **Settings → Background checks**, choose separate intervals for **While charging**, **Plugged in, not charging** and **Unplugged or unknown**, then select **Save intervals**. The portal checks Hyundai's stored status hourly during charging and every six hours otherwise by default. Upgrades keep your previous parked interval for plugged-in idle checks until you change it. The portal switches intervals when Hyundai reports a change, so plugging in may take up to the previous interval to detect. Holiday mode pauses automatic checks.

**Car report** shows when the car reported its status. **Portal checked** shows when the portal last retrieved data from Hyundai. The car's timestamp can stay the same across several successful checks. Use the refresh button beside the theme switch on any page to request a new report. This can wake the car and is limited to once every ten minutes. The portal cannot complete an interactive Hyundai one-time code prompt.

### Cable state and battery history

Choose 1h, 6h, 24h, 7d or 30d, or drag across either battery graph to zoom both to the same interval. The arrows move by one visible window. **Latest** returns to the newest window at the current scale. Zooming and browsing use saved readings without polling the vehicle.

**Battery history** marks charging in green and **Plugged in · Not charging** in purple. Purple requires both a confirmed cable connection and an explicit report that charging is off. An open port or zero power alone is inconclusive. The chart uses saved observations, so it can miss activity between checks. Unknown states and gaps over eight hours break the bands. Older samples generally have no cable state.

### Capture gallery

Open **Surround View** to browse saved captures by date and time. Select a thumbnail to switch between camera views, pan or zoom, and download the selected camera's original JPEG. Browsing uses local data. **Take capture** can wake the car. **Open saved photo** only previews a file on your device.

The gallery starts with the last capture saved by an older release and keeps all new captures by default. Choose **Keep** to limit storage to the latest 10, 25, 50 or 100 captures. Confirming a limit permanently removes older entries. **Delete capture** removes every camera view from that capture. Neither action changes previous backups.

### API diagnostics

**Settings → API diagnostics → Download JSON** exports up to 24 hours of filtered Hyundai status and trip responses for troubleshooting. This adds no vehicle checks. The portal records measurements and timestamps, with a failure marker when a response is unavailable. It excludes authentication traffic, identifiers, GPS coordinates, photos and free text. Demo mode has no Hyundai responses.

The separate local `responses.db` is excluded from portal backups. The running service removes expired entries every minute and also checks expiry at startup and on access. It retains up to 32 MiB of entries and replaces individual responses over 1 MiB with a size marker. Downloads can reveal vehicle activity and travel times. Keep them private and delete them when finished.

### Automatic door locking

Open **Schedules → Add place**. Pick a frequent place from the last 90 days or choose **Draw circle** and tap the centre and edge on the map. You can also save a point from **Location**. Check the position and radius before saving.

Choose **Add schedule**, select the place, set the start and end times, and choose weekdays or one date. An overnight window uses the day it starts. The displayed time zone comes from the server. Enable the schedule only when you want it to operate.

During a window the portal checks Hyundai's stored status every 30 minutes or sooner if your normal interval is shorter. Once it sees the car locked at the place, normal polling resumes. A later unlocked report can trigger another check. Holiday mode pauses automation. The portal must be running, and it may wake the car for fresh status and GPS. See **Log** for results.

The portal cannot detect people or keys left inside. Missing vehicle signals, old GPS data, connectivity problems or API limits can prevent locking. Always verify the doors yourself when needed.

### Vehicle images

The portal checks every model returned by the EU integration for a factory image and exterior colour during the normal vehicle-list request. It can also look up an image using the factory model code, powertrain, production year and paint. Paint selection is available for images with a recognised paint code in the URL.

If Hyundai has no usable image for your car, a **Model example** from [Hyundai UK](https://www.hyundai.com/uk/en/models.html) may appear. Its year, trim and colour can differ. The portal uses a generic illustration if no image matches. Image availability does not establish which vehicle commands your car supports.

Your browser loads manufacturer images from `vehicle-assets.hyundai.com` or `dmassets.hyundai.com`. Hyundai receives the browser IP and requested vehicle variant. The request excludes the portal referrer, VIN and account credentials. Manufacturer images are not bundled in the Docker image.

One instance serves one car. Keep a single application process per volume. Demo and live history use separate directories. Changing the username or configured VIN selects another directory. A change in the vehicle ID within the same directory blocks access to the new vehicle. Use a new volume for a different car.

## Privacy and limitations

- Anyone signed in can see your location and images and operate supported controls. Use a strong password. The supplied configuration binds only to the Docker host's loopback address. For phone access, use a private VPN or an authenticated HTTPS reverse proxy. Keep the raw HTTP port off the public internet.
- Your credentials are in your local environment file and visible to Docker administrators. The Docker volume stores login tokens, status, location samples, trips, command history and the camera gallery in readable form. Protect the host and backups. Signing out ends browser access on that device. Background polling continues. Restarting the container invalidates all portal sessions.
- Map tiles are requested from OpenStreetMap and can reveal the viewed area. The browser also loads Google Fonts and assets from cdnjs. Manual search fetches an index from Hyundai. No project-operated cloud relay is required.
- Remote commands can affect a real vehicle. Verify the result in the car or official app if confirmation is unclear. Repeated polling or wake requests may contribute to 12 V drain, rate limits or loss of access. Unofficial endpoints may stop working. Check applicable service terms and use at your own risk.
- Journey energy is estimated from battery readings or a recent average. Location samples can repeat an older fix. Estimates exclude charging losses and fixed fees. One tariff applies to all dates.

## Updates and backups

Use **Settings → Backup → Download backup** while signed in. The download is a consistent SQLite snapshot checked for database integrity. Finish outstanding car commands first. Saved locations, history, cached trip details, settings, profiles, the camera gallery and the command log are included. Keep this unencrypted file private and download only over a trusted connection. Account login files, access tokens and browser sessions are excluded. Store your local configuration separately.

To restore a trusted snapshot, put a copy named `backup.sqlite3` beside the Compose file in a fresh project with the same vehicle configuration and demo or live mode. Stop the old instance first. The following example uses a new project name and volume. The restore refuses to overwrite an existing data directory. Keep the previous volume until you have verified your history.

```sh
docker compose -p restored run --rm --no-deps -v "$PWD/backup.sqlite3:/backup.sqlite3:ro" portal python -m portal.backup restore /backup.sqlite3
docker compose -p restored up -d
```

Keep the same project directory and Compose project name so Docker reuses the named volume. Before updating, let any queued commands finish, stop the service with `docker compose stop`, and back up the entire volume mounted at `/data` plus your local `.env` separately. Treat both as sensitive.

For a downloaded release, replace `compose.yaml` from the new setup archive, preserve your `.env`, and repeat the startup command. For offline installs, load the matching image first. For a source checkout, update the code and rebuild. Avoid `docker compose down -v` unless you intend to erase the volume. To roll back, restore the matching backup and previous image together.

## Development

```sh
docker build --target test -t portal-test .
docker run --rm --network none portal-test
```

The tests use simulated vehicles and require no Hyundai credentials. Version tags of the form `vX.Y.Z` trigger a Docker build and GitHub release. Report problems with the version, vehicle model and market. Remove credentials, tokens, VINs, coordinates, number plates and images before posting.

[MIT licence](LICENSE). Third-party packages and external services retain their own licences and terms.
