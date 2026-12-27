#!/usr/bin/env bash
set -euo pipefail
ROOT="${1:-$(pwd)/iris-360-sandbox}"
CONFIRM="${CONFIRM_OWNER:-0}"
HF_REPO="${IRIS_HF_REPO:-}"
[[ "$CONFIRM" == "1" ]] || { echo "Blocked: set CONFIRM_OWNER=1 only after owner's approval through the Secretary" >&2; exit 2; }
[[ -n "$HF_REPO" ]] || { echo "Set IRIS_HF_REPO to the exact verified Hugging Face repository" >&2; exit 2; }
REPO="$ROOT/iris-360"; VENV="$ROOT/.venv"; WEIGHTS="$ROOT/weights"; OUT="$ROOT/outputs"; LOGS="$ROOT/logs"
mkdir -p "$ROOT" "$WEIGHTS" "$OUT" "$LOGS"
git clone --branch main --single-branch https://github.com/speridlabs/iris-360.git "$REPO"
python3.12 -m venv "$VENV"
P="$VENV/bin/python"
"$P" -m pip install --upgrade pip
"$P" -m pip install --index-url https://download.pytorch.org/whl/cu130 'torch==2.13.*' 'torchvision==0.24.*'
"$P" -m pip install 'diffusers==0.40.0' 'transformers==5.15.1' 'gradio>=6,<7' psutil pynvml pillow
export HF_HOME="$ROOT/hf-cache" HUGGINGFACE_HUB_CACHE="$ROOT/hf-cache"
"$P" -m pip install -e "$REPO"
cat > "$ROOT/prompts.txt" <<'EOF'
A quiet ancient observatory on a desert plateau at blue hour, no people
A lush alien jungle valley with distant waterfalls, cinematic natural light
A small arctic research station under aurora, wide open snow landscape
An ornate underwater temple seen from a surrounding open water space
A stylized volcanic island panorama at sunset, readable horizon and poles
EOF
for variant in fast dev; do
  "$P" -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='$HF_REPO', local_dir='$WEIGHTS/$variant')"
  "$P" -m iris360.sample --prompt-file "$ROOT/prompts.txt" --variant "$variant" --output-dir "$OUT/$variant" --weights "$WEIGHTS/$variant" 2>&1 | tee "$LOGS/$variant.log"
done
