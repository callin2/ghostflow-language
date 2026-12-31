import Std

namespace GFB30Elapsed
set_option maxRecDepth 16384
set_option maxHeartbeats 4000000
set_option exponentiation.threshold 1100

abbrev Bytes := List Nat
def ascii (s : String) : Bytes := s.toList.map Char.toNat
def limit := 9007199254740991

-- Integer n is a finite binary64 value: +0 or a normal with biased
-- exponent e and 52-bit fraction f. Cross multiply to avoid rounding.
def Exact (n : Nat) : Prop :=
  n = 0 ∨ ∃ e f : Nat, 1023 ≤ e ∧ e ≤ 1075 ∧ f < 2^52 ∧
    n * 2^(1075-e) = 2^52 + f

theorem representable (n : Nat) (h : n ≤ limit) : Exact n := by
  by_cases z : n = 0
  · exact Or.inl z
  have normalize (k m : Nat) (lo : 2^52 ≤ m * 2^k) (hi : m < 2^53) :
      ∃ shift ≤ k, 2^52 ≤ m * 2^shift ∧ m * 2^shift < 2^53 := by
    induction k generalizing m with
    | zero => exact ⟨0, by omega, lo, by simpa using hi⟩
    | succ i ih =>
      by_cases big : 2^52 ≤ m
      · exact ⟨0, by omega, by simpa using big, by simpa using hi⟩
      rw [show 2^(i+1) = 2 * 2^i from Nat.pow_succ', ← Nat.mul_assoc] at lo
      obtain ⟨s, hs, a, b⟩ := ih (m*2) lo (by omega)
      refine ⟨s+1, by omega, ?_⟩
      rw [show 2^(s+1) = 2 * 2^s from Nat.pow_succ', ← Nat.mul_assoc]
      exact ⟨a,b⟩
  unfold limit at h
  obtain ⟨s, hs, a, b⟩ := normalize 52 n (by omega) (by omega)
  refine Or.inr ⟨1075-s, n*2^s - 2^52, by omega, by omega, by omega, ?_⟩
  rw [show 1075 - (1075-s) = s by omega]
  omega

-- Magnitudes in units of the minimum positive subnormal, 2^(-1074).
-- The first disjunct covers zero and subnormals. The second covers every
-- positive finite normal, including candidates outside the integer domain.
def scaled (n : Nat) := n * 2^1074
def Finite64 (y : Nat) : Prop :=
  y < 2^52 ∨ ∃ e f : Nat, 1 ≤ e ∧ e ≤ 2046 ∧ f < 2^52 ∧ y = (2^52 + f) * 2^(e-1)
def Nearest (x y : Nat) : Prop :=
  Finite64 y ∧ ∀ z, Finite64 z → (x-y)+(y-x) ≤ (x-z)+(z-x)

theorem scaled_exact (n : Nat) (h : Exact n) : Finite64 (scaled n) := by
  rcases h with rfl | ⟨e,f,lo,hi,frac,v⟩
  · exact Or.inl (by decide)
  refine Or.inr ⟨e,f,by omega,by omega,frac,?_⟩
  rw [← v,Nat.mul_assoc,← Nat.pow_add,show 1075-e+(e-1) = 1074 by omega]
  rfl

theorem nearest_exact (n y : Nat) (h : Exact n) :
    Nearest (scaled n) y ↔ y = scaled n := by
  have finite := scaled_exact n h
  constructor
  · intro hy
    have := hy.2 _ finite
    omega
  · rintro rfl
    exact ⟨finite,fun z _ => by omega⟩

theorem subtraction (now start y : Nat) (lo : start ≤ now) (hi : now ≤ limit) :
    Nearest (scaled now - scaled start) y ↔ y = scaled (now-start) := by
  have eq : scaled now - scaled start = scaled (now-start) := by
    unfold scaled
    rw [Nat.sub_mul]
  rw [eq]
  exact nearest_exact _ _ (representable _ (by omega))

-- A normal binary64 literal, serialized from its exact fields; small
-- immediates have a separate one-byte instruction.
structure Literal where
  value : Nat
  exponent : Nat
  fraction : Nat
  deriving DecidableEq

def Literal.valid (l : Literal) : Bool :=
  decide (l.value ≤ limit) &&
    (if l.value < 16 then l.exponent == 0 && l.fraction == 0
     else decide (1023 ≤ l.exponent ∧ l.exponent ≤ 1075 ∧ l.fraction < 2^52 ∧
       l.value * 2^(1075-l.exponent) = 2^52 + l.fraction))

def leBytes : Nat → Nat → Bytes
  | 0, _ => []
  | k+1, n => n % 256 :: leBytes k (n / 256)
def text (b : Bytes) := leBytes 2 b.length ++ b
def blob (b : Bytes) := leBytes 4 b.length ++ b
def Literal.code (l : Literal) : Bytes :=
  if l.value < 16 then [32+l.value] else 2 :: leBytes 8 (l.exponent*2^52+l.fraction)

inductive Rel where
  | eq | lt | le | gt | ge | ne
  deriving DecidableEq
def Rel.token : Rel → String
  | .eq => "==" | .lt => "<" | .le => "<=" | .gt => ">" | .ge => ">=" | .ne => "!="
def Rel.test (x y : Nat) : Rel → Bool
  | .eq => x == y | .lt => decide (x < y) | .le => decide (x ≤ y)
  | .gt => decide (x > y) | .ge => decide (x ≥ y) | .ne => !(x == y)

theorem compare_scaled (r : Rel) (x y : Nat) :
    r.test (scaled x) (scaled y) = r.test x y := by
  have pos : 0 < 2^1074 := by decide
  have eq : scaled x = scaled y ↔ x = y :=
    ⟨Nat.eq_of_mul_eq_mul_right pos, fun h => congrArg scaled h⟩
  have lt (a b : Nat) : scaled a < scaled b ↔ a < b :=
    ⟨fun h => Nat.lt_of_not_ge (fun ge => Nat.not_le_of_lt h (Nat.mul_le_mul_right _ ge)),
      fun h => Nat.mul_lt_mul_of_pos_right h pos⟩
  have le (a b : Nat) : scaled a ≤ scaled b ↔ a ≤ b := by
    rw [← Nat.not_lt,lt,Nat.not_lt]
  have beq : (scaled x == scaled y) = (x == y) := by
    apply Bool.eq_iff_iff.mpr
    simp [eq]
  cases r <;> simp [Rel.test,beq,lt,le,GT.gt,GE.ge]

structure Source where
  control : Bytes
  sensor : Bytes -- empty for a timer-driven transition
  state : Bytes
  initial : Bool
  timer : Bytes
  relay : Bytes -- optional candidate output
  ready : Bytes -- optional comparison output
  rel : Rel
  count : Nat
  unit : Nat

def scale : Nat → Nat
  | 0 => 1 | 1 => 1000 | 2 => 60000 | _ => 3600000
def Source.ms (p : Source) := p.count * scale p.unit
def Source.threshold (p : Source) := ascii (toString p.count ++
  match p.unit with | 0 => "ms" | 1 => "s" | 2 => "min" | _ => "h")

def space (n : Nat) := [9,10,13,32].contains n
def word (n : Nat) := decide (65 ≤ n ∧ n ≤ 90 ∨ 97 ≤ n ∧ n ≤ 122 ∨ n = 95 ∨ 48 ≤ n ∧ n ≤ 57)
def reservedNames : List String := /- PROFILE_NAMES -/ []
def declarationHeads : List String := /- DECLARATION_HEADS -/ []
def ident (b : Bytes) := !b.isEmpty && b.length ≤ 96 && b.all word &&
  !(decide (48 ≤ b.headD 0 ∧ b.headD 0 ≤ 57)) && b != ascii "_" &&
  !(List.isPrefixOf (ascii "__gf_") b) && !(reservedNames.any fun s => ascii s == b)
def validNames (control sensor state timer relay ready : Bytes) : Bool :=
  let names := [control,state,timer] ++ [sensor,relay,ready].filter (!·.isEmpty)
  let generated := [ascii "__gf_now_ms",ascii "__gf_timer_since_" ++ timer,
    ascii "__gf_timer_initialized_" ++ timer] ++ (if sensor.isEmpty then [] else
      ["value","ok","fault"].map fun k => ascii ("__gf_sensor_" ++ k ++ "_") ++ sensor)
  names.all ident && decide (names ++ generated).Nodup &&
    !declarationHeads.any (fun k => [state,relay,ready].contains (ascii k))
def lex : Bytes → List Bytes
  | [] => []
  | x::xs =>
    if space x then lex xs else
    match lex xs with
    | [] => [[x]]
    | y::ys =>
      if word x && word (xs.headD 0) then (x::y)::ys
      else if ([60,62,33,61].contains x && xs.headD 0 == 61) ||
              (x == 60 && xs.headD 0 == 45) || (x == 124 && xs.headD 0 == 62)
           then (x::y)::ys else [x]::y::ys

def stmt (p : Source) (i : Nat) : List Bytes :=
  let cmp := [p.timer,ascii p.rel.token,p.threshold]
  let boolDecl := fun (k : String) (b : Bytes) => [ascii k,b,ascii ":",ascii "Bool",ascii ";"]
  match i with
  | 0 => boolDecl "input" p.sensor
  | 1 => [ascii "state",p.state,ascii ":",ascii "Bool",ascii "=",
      ascii (if p.initial then "true" else "false"),ascii ";"]
  | 2 => [ascii "timer",p.timer,ascii "=",ascii "elapsed",ascii "(",p.state,ascii ")",ascii ";"]
  | 3 => [p.state,ascii "'",ascii "=",ascii "if"] ++
      (if p.sensor.isEmpty then cmp else
        [ascii "(",p.sensor,ascii "|>",ascii "recover",ascii "(",ascii "false",ascii ")",ascii ")"]) ++
      [ascii "then",ascii "!",p.state,ascii "else",p.state,ascii ";"]
  | 4 => boolDecl "output" p.relay
  | 5 => [p.relay,ascii "<-",p.state,ascii "'",ascii ";"]
  | 6 => boolDecl "output" p.ready
  | _ => [p.ready,ascii "<-"] ++ cmp ++ [ascii ";"]

structure Layout where
  pre : Bytes
  body : Bytes
  post : Bytes
  order : List Nat

-- Before the transition only declarations contribute nodes. State includes
-- its initial literal, timer includes the state reference and elapsed call.
def nodesBefore (w : Layout) (tag : Nat) : Nat :=
  ((w.order.takeWhile (· != tag)).map fun i =>
    match i with | 1 => 2 | 2 => 3 | _ => 1).sum
def recoverySite (w : Layout) (p : Source) : Nat :=
  if p.sensor.isEmpty then 0 else nodesBefore w 3 + 3
def inputOrigin (w : Layout) (p : Source) : Nat :=
  if p.sensor.isEmpty then 0 else nodesBefore w 0 + 1

def readsSource (raw : Bytes) (w : Layout) (p : Source) : Bool :=
  let required := [1,2,3] ++ (if p.sensor.isEmpty then [] else [0]) ++
    (if p.relay.isEmpty then [] else [4,5]) ++ (if p.ready.isEmpty then [] else [6,7])
  let prior := w.order.takeWhile (· != 3)
  let prose := fun (b : Bytes) => !b.contains 96 && !b.contains 126
  raw == ascii "<!-- ghostflow:gfb30 -->\n" ++ w.pre ++ ascii "```ghost\n" ++ w.body ++ ascii "```" ++ w.post &&
    prose w.pre && prose w.post && (w.pre.isEmpty || w.pre.getLast? == some 10) &&
    w.body.getLast? == some 10 && (w.post.isEmpty || w.post.headD 0 == 10) &&
    validNames p.control p.sensor p.state p.timer p.relay p.ready && p.unit < 4 && p.ms ≤ limit &&
    (!p.ready.isEmpty || (p.sensor.isEmpty && !p.relay.isEmpty)) &&
    w.order.length == required.length && required.all w.order.contains &&
    prior.all (fun i => i != 5 && i != 7) && prior.contains 1 &&
    (p.sensor.isEmpty || prior.contains 0) && (w.order.takeWhile (· != 2)).contains 1 &&
    lex w.body == [ascii "control",p.control,ascii "{"] ++ w.order.flatMap (stmt p) ++ [ascii "}"]

-- Structured target instruction trees. Branch offsets skip the entire
-- first arm and its jump. The state and output rails have different indices.
structure Target where
  name : Bytes
  input : Bytes
  held : Bytes
  init : Bool
  epoch : Bytes
  candidate : Bytes
  comparison : Bytes
  op : Nat
  literal : Literal
  site : Nat
  origin : Nat

inductive Code : Type → Type 1 where
  | old : Code Bool
  | initialized : Code Bool
  | ok : Code Bool
  | payload : Code Bool
  | next : Code Bool
  | yes : Code Bool
  | no : Code Bool
  | clock : Code Nat
  | since : Code Nat
  | zero : Code Nat
  | lit : Literal → Code Nat
  | sub : Code Nat → Code Nat → Code Nat
  | cmp : Nat → Code Nat → Code Nat → Code Bool
  | same : Code Bool → Code Bool → Code Bool
  | neg : Code Bool → Code Bool
  | branch : Code Bool → Code α → Code α → Code α
  | traceRecovery : Code Bool → Code Bool

def emit (t : Target) : Code α → Bytes
  | .old => [4,0,0] | .initialized => [4,2,0] | .ok => [3,1,0] | .payload => [3,0,0]
  | .next => [5,0,0] | .yes => [1,1] | .no => [1,0]
  | .clock => [3,if t.input.isEmpty then 0 else 3,0] | .since => [4,1,0] | .zero => [32]
  | .lit l => l.code
  | .sub a b => emit t a ++ emit t b ++ [20]
  | .cmp op a b => emit t a ++ emit t b ++ [op]
  | .same a b => emit t a ++ emit t b ++ [13]
  | .neg a => emit t a ++ [10]
  | .branch c a b =>
    let x := emit t a
    let y := emit t b
    emit t c ++ [30] ++ leBytes 2 (x.length+3) ++ x ++ [31] ++ leBytes 2 y.length ++ y
  | .traceRecovery a => emit t a ++
    [3,1,0,30,4,0,32,31,5,0,3,2,0,33,19,3,1,0,30,4,0,32,31,1,0,32+t.origin,56] ++ leBytes 4 t.site

def duration : Code Nat := .branch .initialized (.sub .clock .since) .zero
def predicate (t : Target) : Code Bool :=
  if t.op = 18 then .neg (.cmp 13 duration (.lit t.literal))
  else .cmp t.op duration (.lit t.literal)
def transition (t : Target) : Code Bool :=
  .branch (if t.input.isEmpty then predicate t else .traceRecovery (.branch .ok .payload .no))
    (.neg .old) .old
def reset (t : Target) : Code Nat :=
  .branch (.neg .initialized) .clock (.branch (.same (transition t) .old) .since .clock)

def moduleBytes (t : Target) : Bytes :=
  let outputs : List (Bytes × Code Bool) :=
    (if t.candidate.isEmpty then [] else [(t.candidate,.next)]) ++
    (if t.comparison.isEmpty then [] else [(t.comparison,predicate t)])
  let caps := outputs.flatMap (fun x => [1] ++ text (ascii "actuator") ++ text x.1 ++ [1]) ++
    [2] ++ leBytes 2 outputs.length
  let sensor := fun (k : String) => text (ascii ("__gf_sensor_" ++ k ++ "_") ++ t.input)
  [71,70,66,49,30,0,0] ++ text t.name ++ [1,0,0,0] ++
    (if t.input.isEmpty then [1,0] else
      [4,0] ++ sensor "value" ++ [1] ++ sensor "ok" ++ [1] ++ sensor "fault" ++ [2]) ++
    text (ascii "__gf_now_ms") ++ [2,3,0] ++ text t.held ++ [1,if t.init then 1 else 0] ++
    text (ascii "__gf_timer_since_" ++ t.epoch) ++ [2] ++ leBytes 8 0 ++
    text (ascii "__gf_timer_initialized_" ++ t.epoch) ++ [1,0,1,0] ++
    text (ascii "control") ++ [0,0,0,0] ++ blob caps ++
    [3,0,0,0] ++ blob (emit t (transition t)) ++ [1,0] ++ blob (emit t (reset t)) ++
    [2,0] ++ blob (emit t .yes) ++ leBytes 2 outputs.length ++
    outputs.flatMap (fun x => text x.1 ++ [1] ++ blob (emit t x.2)) ++ [0,0]

def readsTarget (raw : Bytes) (t : Target) : Bool :=
  raw == moduleBytes t && validNames t.name t.input t.held t.epoch t.candidate t.comparison &&
  t.literal.valid && decide (13 ≤ t.op ∧ t.op ≤ 18) &&
  (if t.input.isEmpty then t.site == 0 && t.origin == 0
   else decide (0 < t.site ∧ t.site < 2^32 ∧ 0 < t.origin ∧ t.origin < 16))

def opcode : Rel → Nat
  | .eq => 13 | .lt => 14 | .le => 15 | .gt => 16 | .ge => 17 | .ne => 18
def Matches (p : Source) (t : Target) : Prop :=
  t.name = p.control ∧ t.input = p.sensor ∧ t.held = p.state ∧ t.init = p.initial ∧
  t.epoch = p.timer ∧ t.candidate = p.relay ∧ t.comparison = p.ready ∧
  t.op = opcode p.rel ∧ t.literal.value = p.ms
instance (p : Source) (t : Target) : Decidable (Matches p t) := by unfold Matches; infer_instance

structure State where
  held : Bool
  since : Nat
  initialized : Bool
structure Scan where
  now : Nat
  healthy : Bool
  payload : Bool
structure Observation where
  after : State
  requested : List (Bytes × Bool)

def age (s : State) (i : Scan) := if s.initialized then i.now - s.since else 0
def sourceStep (p : Source) (s : State) (i : Scan) : Observation :=
  let due := p.rel.test (age s i) p.ms
  let toggle := if p.sensor.isEmpty then due else i.healthy && i.payload
  let next := if toggle then !s.held else s.held
  let start := if !s.initialized || toggle then i.now else s.since
  ⟨⟨next,start,true⟩,
    (if p.relay.isEmpty then [] else [(p.relay,next)]) ++
    (if p.ready.isEmpty then [] else [(p.ready,due)])⟩

def compareOp (op x y : Nat) : Bool :=
  match op with
  | 13 => x == y | 14 => decide (x < y) | 15 => decide (x ≤ y)
  | 16 => decide (x > y) | _ => decide (x ≥ y)
def eval (s : State) (i : Scan) (next : Bool) : Code α → α
  | .old => s.held | .initialized => s.initialized | .ok => i.healthy | .payload => i.payload
  | .next => next | .yes => true | .no => false
  | .clock => i.now | .since => s.since | .zero => 0 | .lit l => l.value
  | .sub a b => eval s i next a - eval s i next b
  | .cmp op a b => compareOp op (eval s i next a) (eval s i next b)
  | .same a b => eval s i next a == eval s i next b
  | .neg a => !(eval s i next a)
  | .branch c a b => if eval s i next c then eval s i next a else eval s i next b
  | .traceRecovery a => eval s i next a

def targetStep (t : Target) (s : State) (i : Scan) : Observation :=
  let next := eval s i false (transition t)
  ⟨⟨next,eval s i false (reset t),eval s i false .yes⟩,
    (if t.candidate.isEmpty then [] else [(t.candidate,eval s i next .next)]) ++
    (if t.comparison.isEmpty then [] else [(t.comparison,eval s i next (predicate t))])⟩

theorem predicate_correct (p : Source) (t : Target) (h : Matches p t)
    (s : State) (i : Scan) (n : Bool) :
    eval s i n (predicate t) = p.rel.test (age s i) p.ms := by
  obtain ⟨_,_,_,_,_,_,_,op,v⟩ := h
  unfold predicate
  rw [op]
  cases p.rel <;> simp [opcode,eval,duration,compareOp,Rel.test,age,v]

theorem deadline (p : Source) (t : Target) (h : Matches p t) (ge : p.rel = .ge)
    (s : State) (i : Scan) (n : Bool) (lo : s.since ≤ i.now) :
    eval s i n (predicate t) = true ↔
      (if s.initialized then s.since + p.ms ≤ i.now else p.ms = 0) := by
  rw [predicate_correct p t h,ge]
  cases hs : s.initialized <;> simp [Rel.test,age,hs] <;> omega

theorem step_correct (p : Source) (t : Target) (h : Matches p t) (s : State) (i : Scan) :
    targetStep t s i = sourceStep p s i := by
  have pred := predicate_correct p t h s i
  obtain ⟨_,inp,_,_,_,relay,ready,_,_⟩ := h
  have trans : eval s i false (transition t) =
      if (if p.sensor.isEmpty then p.rel.test (age s i) p.ms else i.healthy && i.payload)
      then !s.held else s.held := by
    cases hs : p.sensor.isEmpty <;> cases hh : i.healthy <;>
      simp [transition,eval,inp,hs,hh,pred]
  simp only [targetStep, sourceStep, reset, eval, trans, relay, ready, pred]
  cases s.initialized <;> cases s.held <;>
    cases (if p.sensor.isEmpty then p.rel.test (age s i) p.ms else i.healthy && i.payload) <;> rfl

def SafeStep (s : State) (i : Scan) (o : Observation) : Prop :=
  Exact i.now ∧ Exact s.since ∧ Exact (age s i) ∧
  (if s.initialized then s.since + age s i = i.now else age s i = 0) ∧
  o.after.initialized = true ∧ o.after.since ≤ i.now ∧ Exact o.after.since ∧
  o.after.since = (if !s.initialized || (o.after.held != s.held) then i.now else s.since) ∧
  Exact (i.now - o.after.since) ∧
  (s.initialized = true → ∀ y, Nearest (scaled i.now - scaled s.since) y ↔ y = scaled (age s i)) ∧
  (∀ r threshold, r.test (scaled (age s i)) (scaled threshold) = Rel.test (age s i) threshold r)

theorem scan_bounds (p : Source) (s : State) (i : Scan)
    (lo : s.since ≤ i.now) (hi : i.now ≤ limit) : SafeStep s i (sourceStep p s i) := by
  have ageBound : age s i ≤ i.now := by unfold age; split <;> omega
  have resetLaw : (sourceStep p s i).after.since =
      (if !s.initialized || ((sourceStep p s i).after.held != s.held) then i.now else s.since) := by
    have changed (a b : Bool) : ((if b then !a else a) != a) = b := by
      cases a <;> cases b <;> rfl
    simp only [sourceStep,changed]
  have bound : (sourceStep p s i).after.since ≤ i.now := by rw [resetLaw]; split <;> omega
  refine ⟨representable _ hi,representable _ (by omega),representable _ (by omega),?_,
    rfl,bound,representable _ (by omega),resetLaw,representable _ (by omega),?_,
    fun r k => compare_scaled r _ k⟩
  · unfold age
    cases s.initialized <;> simp [Nat.add_sub_of_le lo]
  intro init y
  simpa [age,init] using subtraction i.now s.since y lo hi

def run (step : State → Scan → Observation) : State → List Scan → List Observation
  | _, [] => []
  | s, i::is => step s i :: run step (step s i).after is
def Accepted : Nat → List Scan → Prop
  | _, [] => True
  | prev, i::is => prev ≤ i.now ∧ i.now ≤ limit ∧ Accepted i.now is
def Safe : State → List Scan → List Observation → Prop
  | _, [], [] => True
  | s, i::is, o::os => SafeStep s i o ∧ Safe o.after is os
  | _, _, _ => False

theorem history (p : Source) (t : Target) (h : Matches p t)
    (s : State) (prev : Nat) (xs : List Scan) (inv : s.since ≤ prev) (admitClock : Accepted prev xs) :
    run (targetStep t) s xs = run (sourceStep p) s xs ∧ Safe s xs (run (targetStep t) s xs) := by
  induction xs generalizing s prev with
  | nil => exact ⟨rfl,True.intro⟩
  | cons i is ih =>
    obtain ⟨lo,hi,rest⟩ := admitClock
    have facts := scan_bounds p s i (Nat.le_trans inv lo) hi
    obtain ⟨eq,safe⟩ := ih (sourceStep p s i).after i.now facts.2.2.2.2.2.1 rest
    rw [run,run,step_correct p t h]
    exact ⟨congrArg (List.cons _) eq,facts,safe⟩

end GFB30Elapsed
