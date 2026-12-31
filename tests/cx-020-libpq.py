"""Private subprocess of the hosted CX-020 test. Uses the runner's libpq."""
import ctypes as c
import json
import os
import re
import sys

if (__name__ != "__main__" or sys.platform != "linux" or os.getenv("CX020_BRIDGE") != "hosted"
        or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"
        or os.getenv("GITHUB_REPOSITORY") != "tayken05/cloud-engineering-agent"
        or os.getenv("GITHUB_REF") not in ("refs/heads/feature/cx-020-actions-reference-integration",
                                           "refs/heads/feature/cx-022-reference-decision-persistence",
                                           "refs/heads/feature/cx-023-reference-decision-reconciliation")
        or os.getenv("CX020_ENDPOINT") != "127.0.0.1:55432"):
    sys.exit(1)

lib = c.CDLL("libpq.so.5")
ptr, integer, text = c.c_void_p, c.c_int, c.c_char_p


def bind(name, result, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, args
    return fn


connect = bind("PQconnectdb", ptr, text)
status = bind("PQstatus", integer, ptr)
execute = bind("PQexecParams", ptr, ptr, text, integer, ptr, c.POINTER(text), ptr, ptr, integer)
result_status = bind("PQresultStatus", integer, ptr)
error_field = bind("PQresultErrorField", text, ptr, integer)
columns = bind("PQnfields", integer, ptr)
count = bind("PQntuples", integer, ptr)
oid = bind("PQftype", c.c_uint, ptr, integer)
is_null = bind("PQgetisnull", integer, ptr, integer, integer)
value = bind("PQgetvalue", text, ptr, integer, integer)
clear = bind("PQclear", None, ptr)
transaction = bind("PQtransactionStatus", integer, ptr)
finish = bind("PQfinish", None, ptr)


def field(result, row, col):
    if is_null(result, row, col):
        return None
    raw = value(result, row, col).decode("utf8")
    kind = oid(result, col)
    if kind == 16:
        return {"t": True, "f": False}[raw]
    if kind in (21, 23):
        return int(raw)
    # Keep int8 as decimal text for Drizzle's bigint number decoder.
    return raw


def run(conn, sql, params):
    args = (text * len(params))(*(None if x is None else str(x).encode() for x in params))
    result = execute(conn, sql.encode(), len(args), None, args, None, None, 0)
    if not result:
        raise RuntimeError("transport")
    try:
        if result_status(result) not in (1, 2):
            code = error_field(result, ord("C"))
            return {"error": code.decode() if code else "unknown"}
        return {"rows": [[field(result, i, j) for j in range(columns(result))]
                         for i in range(count(result))]}
    finally:
        clear(result)


def main():
    # No inherited libpq variables. The parent sends a one-job password on stdin.
    token = sys.stdin.readline().strip()
    if not re.fullmatch("[0-9a-f]{64}", token):
        raise RuntimeError("missing opt-in")
    dsn = ("host=127.0.0.1 hostaddr=127.0.0.1 port=55432 dbname=cx_snapshot "
           "user=cx_fixture sslmode=disable gssencmode=disable connect_timeout=5 "
           "passfile=/dev/null options='-c statement_timeout=5000 -c lock_timeout=2000 "
           "-c idle_in_transaction_session_timeout=15000' password=" + token)
    sessions = []
    clean = True
    try:
        for _ in range(2):
            conn = connect(dsn.encode())
            if not conn:
                raise RuntimeError("connection")
            sessions.append(conn)
            if status(conn) != 0:
                raise RuntimeError("connection")
        for line in sys.stdin:
            session, sql, params = json.loads(line)
            print(json.dumps(run(sessions[session], sql, params)), flush=True)
    finally:
        for conn in sessions:
            try:
                if transaction(conn) != 0:
                    run(conn, "ROLLBACK", [])
                clean = clean and transaction(conn) == 0 and status(conn) == 0
            except Exception:
                clean = False
            finally:
                finish(conn)
        if not clean:
            raise RuntimeError("session cleanup")


try:
    main()
except Exception:
    sys.exit(1)
