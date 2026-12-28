# nanolize — isolated trial package (stage 1 prepared)

This directory contains planning material only. No repository was cloned, no
package was installed, and no network request was made for the trial.

The proposed stand is outside the Workshop checkout, for example
`/tmp/snarkroute-nanolize-trial` on a disposable Linux host. The script refuses
to use the current checkout as its stand. It creates a venv, shallow-clones
`https://github.com/nvlabs/nanolize` at `main`, copies only `nano-coding` and
`nano-code2video` into a one-use skills directory, renders a deterministic
toy sequence, invokes the explicitly approved agent with `product=video`, and
captures network syscalls with `strace`.

The agent command and test key are mandatory environment variables and are not
embedded in files. The script must be run only after the owner approves the
question recorded in `owner-question.md`.

Important limitation: the script is a harness, not evidence that nanolize's
CLI syntax or skill paths are correct. Stage 2 must first inspect the cloned
README and adjust the invocation if needed, recording the exact change. The
script uses a deterministic PPM renderer so the visual criterion can be checked
without downloading Blender weights or models; that isolates code rewriting
from a heavyweight renderer. If the owner wants the Blender path, it needs a
separate explicit download/approval and resource estimate.
