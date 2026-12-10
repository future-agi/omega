# Protect a deployment with Python auth handlers: who may call, and what each caller may do.
import hmac

from omega_client.auth import Auth

# Demo keys only: look callers up in your own user store or identity provider.
API_KEYS = {
    "demo-key-alice": {"id": "alice", "attributes": {"role": "writer"}},
    "demo-key-bob": {"id": "bob", "attributes": {"role": "reader"}},
}

auth = Auth()


@auth.authenticate
def authenticate(request):
    presented = request["headers"].get("x-api-key")  # header names arrive lowercase
    if isinstance(presented, str):
        for key, user in API_KEYS.items():
            if hmac.compare_digest(presented.encode(), key.encode()):
                return user
    return None  # omega serve answers 401


@auth.on("threads:create")
def writers_create_threads(request):
    role = (request["principal"].get("attributes") or {}).get("role")
    if role == "writer":
        return {"allow": True}
    return {"allow": False, "status": 403, "reason": "Only writers create threads."}


@auth.on.threads.delete  # the same key as @auth.on("threads:delete")
def nobody_deletes_threads(request):
    return False  # shorthand for a 403 with the reason "Access denied"
