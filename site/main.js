/* Everything on the page reads without this file; it only adds the poke, the copy button and the nav's mark. */
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

/* ── poke her: she answers back, in order, then starts over ── */
const LINES = ["？", "再戳收费", "刚吃完白饭，不想动", "得加钱", "已记入小本本", "就这？", "我去吃饭了，剩下的你自己弄", "你才大肥鱼！全家都大肥鱼！"];
const poke = $("#poke"), reply = $("#reply");
let n = 0;
poke.addEventListener("click", () => {
  reply.textContent = LINES[n++ % LINES.length];
  for (const [el, name] of [[poke, "squish"], [reply, "pop"]]) {
    el.classList.remove("squish", "pop");
    void el.offsetWidth; // restart the animation on quick pokes
    el.classList.add(name);
  }
});

/* ── nav: mark the section in view ── */
const links = new Map($$(".nav nav a").map((a) => [a.hash.slice(1), a]));
const spy = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) links.forEach((a, id) => (id === e.target.id ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current")));
}, { rootMargin: "-40% 0px -55% 0px" });
$$("main > section").forEach((s) => spy.observe(s));

/* ── copy ── */
for (const btn of $$(".copy")) btn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(btn.dataset.copy);
    btn.textContent = "已复制";
    setTimeout(() => (btn.textContent = "复制"), 1400);
  } catch {}
});
