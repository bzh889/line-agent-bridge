#!/usr/bin/env python3
"""Minimal agent for the bridge: pull, ask a model, reply. Standard library only.

    BRIDGE_URL=... AGENT_SHARED_SECRET=... python3 agent/examples/minimal-agent.py

Replace ask_model() with a call to whatever answers the question.
"""
import json
import os
import time
import urllib.error
import urllib.request

BRIDGE_URL = os.environ["BRIDGE_URL"].rstrip("/")
SECRET = os.environ["AGENT_SHARED_SECRET"]


def call(method, path, body=None):
    request = urllib.request.Request(
        BRIDGE_URL + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {SECRET}",
            "Content-Type": "application/json",
            "User-Agent": "line-agent-example",
        },
    )
    with urllib.request.urlopen(request, timeout=40) as response:
        return json.load(response)


def ask_model(item):
    # Placeholder. Send item["text"] (and item["context"] for earlier messages) to any
    # model API, local model, or other program, and return its answer as a string.
    # For an HTTP API this is usually one POST with YOUR_MODEL_API_KEY in a header.
    return f"(model placeholder) {item['text']}"


def handle(item):
    if item["kind"] != "message":
        call("POST", "/agent/ack", {"id": item["id"]})  # join and leave cannot be replied to
        return
    answer = ask_model(item)[:5000]  # LINE text limit
    call("POST", "/agent/reply", {"id": item["id"], "messages": [{"type": "text", "text": answer}]})


while True:
    try:
        items = call("GET", "/agent/pull?wait=25000")["items"]
    except (urllib.error.URLError, TimeoutError) as err:
        print("pull failed:", err, flush=True)
        time.sleep(3)
        continue
    for item in items:
        try:
            handle(item)
            print(item["kind"], item["id"], "done", flush=True)
        except (urllib.error.URLError, TimeoutError) as err:
            print(item["kind"], item["id"], "failed:", err, flush=True)
