PRACTICE=practice
URL=http://127.0.0.1:8080/manifest.json

build_app() {   # build_app 1.0.1
  npm run build -- app --version "$1" --out "$PRACTICE/app-$1.cjs" \
    --public-key keys/signing.pub --manifest-url "$URL"
}
ship() {        # ship 1.0.1 : build from the current code and publish it
  build_app "$1" && npm run release -- publish --artifact "$PRACTICE/app-$1.cjs" \
    --version "$1" --key keys/signing.key --root "$PRACTICE/releases"
}
fresh() {       # fresh 1.0.0 : wipe the scratch world, publish and install that version
  rm -rf "$PRACTICE/client" "$PRACTICE/releases" && mkdir -p "$PRACTICE/releases" \
    && ship "$1" && npm run build -- install --launcher dist/launcher/nametag \
    --app "$PRACTICE/app-$1.cjs" --version "$1" --out-dir "$PRACTICE/client"
}
client() {      # run the installed client, polling every 2 seconds
  NAMETAG_DATA_DIR="$PRACTICE/client" NAMETAG_FIRST_CHECK_DELAY_SECONDS=0 \
    NAMETAG_POLL_INTERVAL_SECONDS="${NAMETAG_POLL_INTERVAL_SECONDS:-2}" "$PRACTICE/client/nametag"
}
ship_big() {    # ship_big 1.0.1 5000000 : publish a version padded with N extra bytes
  build_app "$1" && node -e 'require("fs").appendFileSync(process.argv[1], "\n//" + "x".repeat(Number(process.argv[2])))' \
    "$PRACTICE/app-$1.cjs" "${2:-5000000}" \
    && npm run release -- publish --artifact "$PRACTICE/app-$1.cjs" --version "$1" \
      --key keys/signing.key --root "$PRACTICE/releases"
}
install_n() {
  for n in "$@"; do npm run build -- install --launcher dist/launcher/nametag \
    --app "$PRACTICE/app-1.0.0.cjs" --version 1.0.0 --out-dir "$PRACTICE/client-$n"; done
}
run_n() {
  NAMETAG_DATA_DIR="$PRACTICE/client-$1" NAMETAG_FIRST_CHECK_DELAY_SECONDS=0 \
    NAMETAG_POLL_INTERVAL_SECONDS="${NAMETAG_POLL_INTERVAL_SECONDS:-2}" "$PRACTICE/client-$1/nametag"
}
stopall() {     # stop everything the demos start, in every terminal
  pkill -TERM -f "$PRACTICE/client[^ ]*/nametag" 2>/dev/null
  pkill -f "$PRACTICE/slow-server.mjs" 2>/dev/null
  pkill -f "src/server/main.ts" 2>/dev/null
  true
}
