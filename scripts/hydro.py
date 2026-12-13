"""Read public daily tables. Never replace missing observations with estimates."""
import json, re
from datetime import datetime
from zoneinfo import ZoneInfo
from pathlib import Path
from playwright.sync_api import sync_playwright

AP = "https://ap-reservoirs.vercel.app/reservoirs"
HYD = "https://hyderabad.urbanobservatory.in/live/reservoirs/"
DATE = r"(\d{1,2} [A-Za-z]{3} \d{4})"
TODAY = datetime.now(ZoneInfo("Asia/Kolkata")).date()

def parse(url, body):
    s = " ".join(body.split())
    pattern = r"Latest snapshot\s*·?\s*" if url == AP else r"City reservoirs are.{0,130}?(?:ago|last year)\s*"
    date = datetime.strptime(re.search(pattern+DATE, s, re.I)[1], "%d %b %Y").date()
    if date > TODAY:
        raise ValueError("future reading")
    for name in (["Srisailam","Nagarjuna Sagar"] if url == AP else ["Himayat Sagar","Osman Sagar","Manjira","Singur"]):
        item = {"date":date.isoformat()}
        if url == AP:
            m = re.search(name+r"(?: R)?\s+([\d.]+)\s*/\s*([\d.]+)\s*TMC\s*([\d.]+)%", s, re.I)
            if not m:
                continue
            storage, capacity, pct = map(float,m.groups())
            if not (0 <= storage <= capacity and capacity > 0 and abs(storage/capacity*100-pct)<0.3):
                continue
            item.update(tmc=storage,capacity=capacity)
        else:
            m = re.search(name+r"\s*was\s*[\d.]+%\s*,?\s*now\s*([\d.]+)%",s,re.I)
            if not m:
                # Cards sort historical and current labels by height.
                # Remove labelled references before selecting today's value.
                cards = re.sub(r"(?:last yr|avg)\s*[\d.]+%", " ", s, flags=re.I)
                m = re.search(r"([\d.]+)%\s*"+name+r"\s*[\d.]+\s*TMC when full",cards,re.I)
            if not m:
                continue
            pct = float(m[1])
        if 0 <= pct <= 100:
            yield name, dict(item,pct=pct)

def main():
    path = Path("data/hydro.json")
    data = json.loads(path.read_text())
    seen = set()
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome",headless=True)
        for url in [AP,HYD]:
            page = browser.new_page(timezone_id="Asia/Kolkata")
            try:
                page.goto(url,wait_until="domcontentloaded",timeout=45000)
                expected = 2 if url == AP else 4
                for _ in range(12):
                    body = page.locator("body").inner_text(timeout=5000)
                    try:
                        rows = dict(parse(url,body))
                    except (TypeError,ValueError):
                        rows = {}
                    if len(rows)==expected:
                        break
                    page.wait_for_timeout(1500)
                for name,row in rows.items():
                    print(name,row)
                    if row["date"] >= data.get(name,{}).get("date",""):
                        data[name] = row
                        seen.add(name)
                if len(rows)<expected:
                    print("::warning::Incomplete public table",url," ".join(body.split())[:800])
            except Exception as exc:
                print("::warning::",url,str(exc)[:300])
            finally:
                page.close()
        browser.close()
    if not seen:
        raise SystemExit("No usable readings. Preserving prior observations.")
    path.write_text(json.dumps(data,indent=2)+"\n")

if __name__ == "__main__":
    main()
