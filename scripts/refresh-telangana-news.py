"""Publish dated headlines with an explicit Telangana location."""
import concurrent.futures
import datetime as dt
import email.utils
import html
import json
import pathlib
import re
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

ROOT = pathlib.Path(__file__).resolve().parents[1]
PAGE = (ROOT / "index.html").read_text()
DISTRICTS = PAGE.split("const DISTRICTS=[", 1)[1].split("];", 1)[0]
NAMES = re.findall(r"name:'([^']+)'", DISTRICTS)
LOCAL = re.compile(
    r"\b(?:" + "|".join(map(re.escape, NAMES + [
        "Telangana", "Secunderabad", "Cyberabad", "GHMC", "HMDA",
        "Ranga Reddy", "Mahbubnagar", "Kothagudem", "Medchal", "Malkajgiri",
    ])) + r")\b", re.I
)
OTHER = re.compile(
    r"\b(?:Andhra Pradesh|Tamil Nadu|Karnataka|Maharashtra|Kerala|Odisha|"
    r"Chhattisgarh|Gujarat|Rajasthan|Uttar Pradesh|Madhya Pradesh|Bihar|"
    r"West Bengal|Punjab|Haryana|Jharkhand|Goa|Delhi|Puducherry|"
    r"Assam|Tripura|Manipur|Meghalaya|Mizoram|Nagaland|Sikkim|"
    r"Arunachal Pradesh|Himachal Pradesh|Uttarakhand|Jammu|Kashmir|"
    r"Pakistan|Sindh|Karachi|Amaravati|Vijayawada|Visakhapatnam|"
    r"Mumbai|Bengaluru|Bangalore|Chennai)\b", re.I
)
QUERIES = [
    "Telangana OR Hyderabad OR Secunderabad OR Cyberabad",
    "Warangal OR Karimnagar OR Nizamabad OR Khammam OR Adilabad",
]
SOURCES = [
    ("https://www.siasat.com/news/telangana/feed/", "The Siasat Daily"),
    *[
        ("https://news.google.com/rss/search?" + urllib.parse.urlencode({
            "q": query + " when:3d", "hl": "en-IN", "gl": "IN", "ceid": "IN:en",
        }), None)
        for query in QUERIES
    ],
]
NOW = dt.datetime.now(dt.timezone.utc)


def collect(source):
    url, publisher = source
    request = urllib.request.Request(url, headers={"User-Agent": "TelanganaMonitor RSS reader"})
    with urllib.request.urlopen(request, timeout=25) as response:
        root = ET.fromstring(response.read(2_000_000))

    headlines = []
    for item in root.findall("./channel/item"):
        title = html.unescape(item.findtext("title", "")).strip()
        source_name = publisher or item.findtext("source", "").strip()
        if source_name and title.endswith(" - " + source_name):
            title = title[:-(len(source_name) + 3)]
        if not LOCAL.search(title) or OTHER.search(title):
            continue
        link = item.findtext("link", "").strip()
        parsed = urllib.parse.urlsplit(link)
        if parsed.scheme != "https" or not parsed.hostname or not source_name:
            continue
        try:
            published = email.utils.parsedate_to_datetime(item.findtext("pubDate", ""))
        except (TypeError, ValueError):
            continue
        if published.tzinfo is None or not NOW - dt.timedelta(days=3) <= published <= NOW:
            continue
        headlines.append({
            "title": title, "link": link, "source": source_name,
            "pubDate": published.astimezone(dt.timezone.utc).isoformat(),
        })
    return headlines


def main():
    articles = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(SOURCES)) as executor:
        for source, job in zip(SOURCES, [executor.submit(collect, source) for source in SOURCES]):
            try:
                for item in job.result():
                    articles.setdefault(item["title"].casefold(), item)
            except (OSError, ValueError, ET.ParseError) as error:
                print(f"{urllib.parse.urlsplit(source[0]).hostname}: {error}")
    if not articles:
        raise SystemExit("No recent Telangana headlines collected; previous snapshot retained.")
    by_date = sorted(articles.values(), key=lambda item: item["pubDate"], reverse=True)
    output = ROOT / "data" / "telangana-news.json"
    pending = output.with_suffix(".tmp")
    pending.write_text(json.dumps({"updatedAt": NOW.isoformat(), "articles": by_date[:60]}, ensure_ascii=False))
    pending.replace(output)
    print(f"Published {min(60, len(by_date))} Telangana headlines.")


if __name__ == "__main__":
    main()
