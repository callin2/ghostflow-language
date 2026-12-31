<!-- ghostflow:gfb30 -->
# Latching request

Toggle on a healthy true input. Keep the previous state on a fault.

```ghost
control Toggle {
  input trigger: Bool;
  state held: Bool = false;
  output lamp: Bool;
  held' = if (trigger |> recover(false)) then !held else held;
  lamp <- held';
}
```
