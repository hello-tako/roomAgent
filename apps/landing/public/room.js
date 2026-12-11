/* global document, navigator, window, FormData, fetch, AbortSignal */
(() => {
  const demo = document.querySelector("[data-demo]");
  if (demo) {
    demo.hidden = false;
    const parent = demo.closest(".room");
    const events = Array.from(parent.querySelectorAll(".events li"));
    const counter = parent.querySelector(".demofoot span");
    const live = parent.querySelector("[data-event-status]");
    let selected = 0;
    const update = (announce) => {
      events.forEach((el, i) => {
        el.classList.toggle("selected", i === selected);
      });
      counter.textContent = "0" + (selected + 1) + " / 04";
      demo.textContent =
        (selected === events.length - 1 ? demo.dataset.reset : demo.dataset.next) + " →";
      if (announce) live.textContent = events[selected].querySelector("div").innerText;
    };
    demo.addEventListener("click", () => {
      selected = (selected + 1) % events.length;
      update(true);
    });
    update(false);
  }
  for (const button of document.querySelectorAll("[data-copy]")) {
    if (!navigator.clipboard?.writeText) continue;
    button.hidden = false;
    const original = button.textContent;
    button.addEventListener("click", async () => {
      const code = button.closest(".codebox").querySelector("code");
      try {
        await navigator.clipboard.writeText(code.textContent);
        button.textContent = button.dataset.copied;
        window.setTimeout(() => {
          button.textContent = original;
        }, 1500);
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        code.parentElement.focus();
      }
    });
  }
  const form = document.querySelector("[data-waitlist]");
  if (!form || !form.dataset.key) return;
  const submit = form.querySelector("[type=submit]"),
    load = form.querySelector("[data-challenge]");
  const result = form.querySelector("[data-result]");
  let token = "",
    widget,
    loading = false;
  load.hidden = false;
  const expire = () => {
    token = "";
    submit.disabled = true;
  };
  const failed = () => {
    expire();
    result.textContent = form.dataset.retry;
    load.disabled = false;
    load.hidden = false;
    loading = false;
  };
  load.addEventListener("click", () => {
    if (loading) return;
    loading = true;
    load.disabled = true;
    result.textContent = "";
    const mount = () => {
      try {
        if (widget !== undefined) window.turnstile.remove(widget);
        widget = window.turnstile.render(form.querySelector("[data-widget]"), {
          sitekey: form.dataset.key,
          action: "waitlist",
          theme: "auto",
          language: document.documentElement.lang,
          callback: (value) => {
            token = value;
            submit.disabled = !value;
          },
          "expired-callback": failed,
          "error-callback": failed,
          "timeout-callback": failed,
        });
        load.hidden = true;
      } catch {
        failed();
      }
    };
    if (window.turnstile) return mount();
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = mount;
    script.onerror = () => {
      script.remove();
      failed();
    };
    document.head.append(script);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!token || submit.disabled || !form.reportValidity()) return;
    const values = new FormData(form),
      payload = {
        email: values.get("email"),
        company: values.get("company"),
        note: values.get("note"),
        website: values.get("website"),
        turnstile_token: token,
      };
    expire();
    try {
      const response = await fetch(form.action, {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        credentials: "omit",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (response.status === 202) {
        form.reset();
        form.querySelector("[data-widget]").hidden = true;
        form.querySelector("fieldset").disabled = true;
        result.textContent = form.dataset.ok;
        return;
      }
      failed();
      if (response.status === 429) result.textContent = form.dataset.limit;
    } catch {
      failed();
    }
  });
})();
