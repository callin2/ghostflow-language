# 한글 원문
<!-- ghostflow:gfb30 -->

<!-- ghostflow:anchor id=GF-ASSUME-FOLLOW kind=assumption status=unconfirmed origin=ai -->
> Turn off on input fault.

```ghost
control Check {
  input permit: Bool { stale_after = 250ms; recover_after = 1 samples; }
  output lamp: Bool;
  // ghostflow:link id=GF-ASSUME-FOLLOW relation=assumes
  lamp <- permit |> recover(false);
}
```
