"""Hermes model-provider registration. Install explicitly; no CoS or Hermes core edits."""
import sys

from hermes_sdk import Plugin
from hermes_sdk.providers import ProviderProfile

from .client import CoSError, ControlClient, DelegatedClient


def terminal_error(error, **kwargs):
    # CoS may already have accepted a message. Even a timeout must not initiate a
    # new chat, rotate accounts or fall back to another model automatically.
    return {"reason": "format_error", "retryable": False, "should_compress": False,
            "should_rotate_credential": False, "should_fallback": False}


class CoSProfile(ProviderProfile):
    def create_client(self, **kwargs):
        return DelegatedClient(**kwargs)

    def fetch_models(self, *, timeout=8.0, **kwargs):
        try:
            return [choice.id for choice in ControlClient().discover(timeout=timeout)]
        except CoSError:
            return []

    def discover_models(self, **kwargs):
        try:
            return [{"id": choice.id, "label": f"{choice.label} — {choice.effort}"}
                    for choice in ControlClient().discover(timeout=8)]
        except CoSError:
            return []

    def setup_status(self, **kwargs):
        try:
            ControlClient().health(actions=True, timeout=5)
            return {"available": True, "logged_in": True,
                    "detail": "CoS local action API is enabled; account availability comes from its picker"}
        except CoSError as exc:
            return {"available": False, "logged_in": False, "detail": str(exc)}


plugin = Plugin()
plugin.provider(CoSProfile(
    name="cos",
    display_name="Chat On Steroids (delegated text)",
    description="Explicit model/effort selection using the local CoS Control API",
    auth_type="external_process",
    base_url="process://cos",
    process_command=sys.executable,
    process_runs_own_tools=True,
    supports_streaming=False,
    strict_client=True,
    supports_health_check=False,
    supports_vision=False,
    fallback_models=(),
    classify_api_error=terminal_error,
))
