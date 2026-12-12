"""Read-only discovery for ModelScope International; never starts paid resources."""
import argparse
import json
import os
import sys
import urllib.request
import urllib.error

BASE = "https://modelscope.ai/openapi/v1"
FREE_CPU = "platform/2v-cpu-16g-mem"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def get(path, token=None):
    headers = {"Accept": "application/json", "User-Agent": "SnarkRoute-ModelScope-discovery/1"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(BASE + path, headers=headers)
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=15) as response:
        data = json.loads(response.read(1024 * 1024))
    if data.get("success") is not True:
        raise ValueError("ModelScope did not confirm success")
    return data["data"]

def free_studio(data):
    return any(isinstance(item, dict) and item.get("name") == FREE_CPU
               and item.get("resource_type") == "free"
               and "docker" in item.get("supported_sdk_types", [])
               for item in data.get("hardware", []))

def probe():
    out = {"provider": "modelscope", "endpoint": BASE,
           "studio": {"tier": FREE_CPU, "free_tier_confirmed": False,
                      "account_verified": False, "ready": False},
           "notebook": {"ready": False, "start_api_verified": False},
           "max_cost": 0, "dispatch_enabled": False}
    try:
        out["studio"]["free_tier_confirmed"] = free_studio(get("/studios/hardware"))
    except (OSError, ValueError, KeyError, TypeError) as e:
        out["studio"]["hardware_error"] = type(e).__name__
    token = os.environ.get("MODELSCOPE_API_KEY")
    out["studio"]["token_configured"] = bool(token)
    if token:
        try:
            get("/users/me", token)
            out["studio"]["account_verified"] = True
        except (OSError, ValueError, KeyError, TypeError) as e:
            out["studio"]["account_error"] = type(e).__name__
    out["studio"]["reason"] = "Deployment and end-to-end smoke not verified"
    out["notebook"]["reason"] = "Account login and supported remote execution interface not verified"
    return out

def self_test():
    tier = {"name": FREE_CPU, "resource_type": "free", "supported_sdk_types": ["docker"]}
    assert free_studio({"hardware": [tier]})
    assert not free_studio({"hardware": [{**tier, "resource_type": "paid"}]})
    assert not free_studio({"hardware": [{**tier, "name": "paid/anything"}]})
    assert not free_studio({"hardware": []})
    assert not free_studio({"hardware": [{**tier, "supported_sdk_types": ["static"]}]})
    print("5 offline checks passed")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    else:
        result = probe()
        print(json.dumps(result, ensure_ascii=True, indent=2))
        sys.exit(0 if result["studio"]["free_tier_confirmed"] else 1)
