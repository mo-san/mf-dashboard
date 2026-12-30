"""Anonymous HTTP responses for the real crawler, including its Web refresh callback."""
from collections import Counter
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

GROUP = '<select name="group_id_hash"><option value="0">全体</option></select>'
ACCOUNT = '<a href="/accounts/show/bank-1">試験銀行</a>'


def pages(delay, mismatch):
    today = datetime.now(timezone(timedelta(hours=9))).date()
    yesterday = today - timedelta(days=1)
    deposit = '<a href="/accounts/show/missing">試験銀行</a>' if mismatch else ACCOUNT
    return {
        "/": f"""
            <a href="/clicked" style="pointer-events:none" id="refresh">一括更新</a>
            <script>
            addEventListener('DOMContentLoaded', () => setTimeout(() => {{
                document.querySelector('#refresh').style.pointerEvents = 'auto'
            }}, {delay}))
            </script>
            <div class="heading-radius-box">12,345円</div>
            <table class="pfm-sheet-table"><tr><td>0%</td><td>0円</td></tr>
            <tr><td>0%</td><td>0円</td></tr></table>
            <div class="facilities accounts-list">
              <div class="heading-category-name">銀行</div>
              <div class="account"><div class="heading-accounts">{ACCOUNT}</div></div>
            </div>""",
        "/accounts": f"""
            <table id="account-table"><tr><th>登録名</th></tr>
              <tr><td class="service">{ACCOUNT}</td><td>12,345円</td><td>{today}</td>
              <td class="account-status">正常</td></tr></table>""",
        "/accounts/show/bank-1": "<h1>試験銀行</h1>",
        "/clicked": "更新開始",
        "/bs/portfolio": f"""
            <h1 class="heading-normal">預金・現金</h1>
            <table class="table-depo"><tr><td>普通預金</td><td>12,345円</td><td>{deposit}</td></tr></table>""",
        "/bs/liability": "負債なし",
        "/bs/history": f"""
            <a href="/bs/history/csv">CSV</a>
            <table class="table-bordered">
            <thead><tr><th>日付</th><th>合計</th><th>預金・現金</th><th>詳細</th></tr></thead>
            <tbody><tr><th>{today}</th><td>12345</td><td>12345</td></tr>
            <tr><th>{yesterday}</th><td>12245</td><td>12245</td></tr></tbody></table>""",
        "/bs/history/csv": (f"日付,合計（円）,預金・現金（円）\n{today},12345,12345\n"
                            f"{yesterday},12245,12245\n").encode("cp932"),
        "/spending_targets/edit": '<table class="table-bordered"><tr><td>予算</td></tr></table>',
        "/cf": f"""
            <a href="/cf/csv?year={today.year}&month={today.month}">CSV</a>
            <table id="monthly_total_table_kakeibo">
            <tr><td>0</td><td></td><td>100</td><td></td><td>-100</td></tr></table>
            <table id="cf-detail-table"><tr id="js-transaction-tx-1" class="">
            <td></td><td>{today:%m/%d}</td><td>試験の支出</td><td>-100</td><td>試験銀行</td>
            <td>食費</td><td>食料品</td></tr></table>
            <button class="fc-button-prev" onclick="previous()">前月</button>
            <script>
            let callback
            window.jQuery = () => ({{on: (_, fn) => callback = fn, off: () => {{}}}})
            async function previous() {{
              await fetch('/cf/fetch')
              callback(null, null, {{url: '/cf/fetch'}})
            }}
            </script>""",
        "/cf/fetch": "これ以上の履歴なし",
    }


class Fixture(ThreadingHTTPServer):
    def __init__(self, delay, mismatch=False):
        self.counts = Counter()
        self.pages = pages(delay, mismatch)
        super().__init__(("127.0.0.1", 8080), Handler)
        self.thread = Thread(target=self.serve_forever)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.shutdown()
        self.server_close()
        self.thread.join()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.counts[self.path] += 1
        page = self.server.pages.get(self.path)
        if page is None:
            self.send_error(404)
            return
        csv = isinstance(page, bytes)
        data = page if csv else ('<!doctype html><meta charset="utf-8">' + GROUP + page).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/csv" if csv else "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path != "/api/refresh/" or self.headers.get("Authorization") != "Bearer e2e":
            self.send_error(403)
            return
        self.server.counts[self.path] += 1
        self.send_response(200)
        self.end_headers()
