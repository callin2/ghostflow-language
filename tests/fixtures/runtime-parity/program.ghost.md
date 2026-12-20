<!-- ghostflow:remote-panel selector=permit active=high buttons=button -->
<!-- ghostflow:gfb30 -->
# Scheduled lamp / 예약 조명

```ghost
control Lamp {
  input permit: Bool { stale_after = 100ms; recover_after = 2 samples; }
  input button: Bool { stale_after = 100ms; recover_after = 2 samples; }
  config enabled: Bool = false { access = operator; label = "Enable"; }
  schedule visit: Daily {
    timezone = "Asia/Seoul"; at = time`00:01`; on = day`mon,wed,fri`;
    dst_missing = skip; dst_repeated = first;
    basis = pulse; when = true; clock = trusted_only;
    gap = skip_after(60s); recovery = baseline; fallback = skip;
  }
  schedule dawn: Solar {
    timezone = "Asia/Seoul"; latitude = 37.5665; longitude = 126.978;
    at = sun`rise`; basis = pulse; when = true; clock = trusted_only;
    gap = skip_after(60s); recovery = baseline; fallback = skip;
  }
  schedule dusk: Solar {
    timezone = "Asia/Seoul"; latitude = 37.5665; longitude = 126.978;
    at = sun`set`; basis = pulse; when = true; clock = trusted_only;
    gap = skip_after(60s); recovery = baseline; fallback = skip;
  }
  output lamp: Bool;
  lamp <- (permit |> recover(false)) && (enabled |> recover(false)) && ((button |> recover(false)) || visit.due || dawn.due || dusk.due);
}
```
