namespace GFB30Safety

abbrev Bytes := List Nat
def ascii (s : String) : Bytes := s.toList.map Char.toNat
def u16 (n : Nat) : Bytes := [n % 256, n / 256]
def field (s : Bytes) := u16 s.length ++ s
def blob (s : Bytes) := u16 s.length ++ [0,0] ++ s

structure Rule where
  mutex : Bool
  lhs : Nat
  rhs : Nat
  deriving DecidableEq

-- Equality includes the kind and both indices in source order. Retain one
-- copy per maximal adjacent run, never sorting or collecting distant copies.
def encodedRules : List Rule → List Rule
  | [] => []
  | [a] => [a]
  | a :: b :: rs =>
    if a = b then encodedRules (b :: rs) else a :: encodedRules (b :: rs)

-- Applies in particular to every per-port permission predicate on any
-- snapshot, and to satisfaction of all rules on the final safe vector.
theorem all_encoded (rs : List Rule) (f : Rule → Bool) :
    (encodedRules rs).all f = rs.all f := by
  induction rs with
  | nil => rfl
  | cons a rs ih =>
    cases rs with
    | nil => rfl
    | cons b rest =>
      by_cases eq : a = b
      · subst a
        simp [encodedRules, ih]
      · simp [encodedRules, eq, ih]

structure Program where
  name : Bytes
  inputs : List Bytes
  outputs : List Bytes
  rules : List Rule

def letter (n : Nat) : Bool := (65 ≤ n && n ≤ 90) || (97 ≤ n && n ≤ 122)
def validName (s : Bytes) : Bool :=
  letter (s.headD 0) && s.length ≤ 24 &&
  s.all (fun n => letter n || (48 ≤ n && n ≤ 57) || n == 95) &&
  !(@RESERVED_NAMES@ : List String).any (fun k => ascii k == s)

def valid (p : Program) : Bool :=
  let n := p.inputs.length
  let names := p.inputs ++ p.outputs
  (n == 2 || n == 3) && p.outputs.length == n &&
    validName p.name && names.all validName && names.eraseDups.length == names.length &&
    !(@DECLARATION_HEADS@ : List String).any (fun k => p.outputs.contains (ascii k)) &&
    1 ≤ p.rules.length && p.rules.length ≤ 4 &&
    p.rules.all (fun r => r.lhs < n && r.rhs < n && r.lhs != r.rhs)

def port (p : Program) (i : Nat) := p.outputs[i]?.getD []
def document (p : Program) : Bytes :=
  ascii "<!-- ghostflow:gfb30 -->\n```ghost\ncontrol " ++ p.name ++ ascii " {\n  input " ++
  List.intercalate (ascii ", ") p.inputs ++ ascii ": Bool;\n  output " ++
  List.intercalate (ascii ", ") p.outputs ++ ascii ": Bool;\n" ++
  (p.outputs.zip p.inputs).flatMap (fun (o,i) =>
    ascii "  " ++ o ++ ascii " <- " ++ i ++ ascii " |> recover(false);\n") ++
  p.rules.flatMap (fun r =>
    let x := port p r.lhs
    let y := port p r.rhs
    if r.mutex then ascii "  require !(" ++ x ++ ascii " && " ++ y ++ ascii ");\n"
    else ascii "  require " ++ x ++ ascii " => " ++ y ++ ascii ";\n") ++
  ascii "}\n```\n"

-- The expression blocks remain raw. Check every other byte, including the
-- capability query, counts, empty state/update sections and constraint tail.
def moduleBytes (p : Program) (blocks : List Bytes) : Bytes :=
  let n := p.inputs.length
  let rules := encodedRules p.rules
  let query := p.outputs.flatMap (fun o => [1] ++ field (ascii "actuator") ++ field o ++ [1])
  [71,70,66,49,30,0,0] ++ field p.name ++ [1,0,0,0] ++ u16 (3*n) ++
  p.inputs.flatMap (fun i =>
    field (ascii "__gf_sensor_value_" ++ i) ++ [1] ++
    field (ascii "__gf_sensor_ok_" ++ i) ++ [1] ++
    field (ascii "__gf_sensor_fault_" ++ i) ++ [2]) ++
  [0,0,1,0] ++ field (ascii "control") ++ [0,0,0,0] ++ blob (query ++ [2] ++ u16 n) ++
  [0,0] ++ u16 n ++
  (p.outputs.zip blocks).flatMap (fun (o,b) => field o ++ [1] ++ blob b) ++
  u16 rules.length ++ rules.flatMap (fun r =>
    [if r.mutex then 2 else 1,2,0] ++ field (port p r.lhs) ++ field (port p r.rhs))

-- Invert exactly the three branches of recover(false) and RESULT_TRACE.
-- Only the first branch contributes to the logical Bool. The two trace
-- operands and their site are checked but result metadata is not observed.
def decode (n i : Nat) (b : Bytes) : Option Nat :=
  let v := b[7]?.getD 255
  let k := v+1
  if v == 3*i && b == [3,k,0,30,6,0,3,v,0,31,2,0,1,0,
     3,k,0,30,4,0,32,31,5,0,3,v+2,0,33,19,
     3,k,0,30,4,0,32,31,1,0,33+i,56,n+4+5*i,0,0,0]
  then some (v/3) else none

inductive Reading where
  | low | high | fault
abbrev Frame := Reading × Reading × Reading
def samples (x : Frame) := [x.1,x.2.1,x.2.2]
abbrev Bits := List Bool
structure Scan where
  requested : Bits
  safe : Bits
  deriving DecidableEq

-- Source: keep a true request iff every applicable prerequisite holds
-- and no mutex partner is active in the previous snapshot.
def onAt (xs : Bits) (i : Nat) := xs[i]?.getD false
def allowed (xs : Bits) (i : Nat) (r : Rule) : Bool :=
  if r.mutex then !(i == r.lhs && onAt xs r.rhs || i == r.rhs && onAt xs r.lhs)
  else i != r.lhs || onAt xs r.rhs

def refine (p : Program) (xs : Bits) : Bits :=
  xs.zipIdx.map fun (b,i) => b && p.rules.all (allowed xs i)

def sourceStep (p : Program) (x : Frame) : Scan :=
  let req := ((samples x).take p.inputs.length).map fun
    | .high => true
    | .low | .fault => false
  ⟨req, Nat.repeat (refine p) req.length req⟩

-- Target: collect named blocking groups before clearing any actuator.
abbrev Values := List (Bytes × Bool)
def active (vs : Values) (o : Bytes) := vs.any fun (k,b) => k == o && b
def project (p : Program) : Nat → Values → Values
  | 0, vs => vs
  | fuel+1, vs =>
    let blocked := (encodedRules p.rules).flatMap fun r =>
      let a := port p r.lhs
      let b := port p r.rhs
      if active vs a && (active vs b == r.mutex) then
        if r.mutex then [a,b] else [a]
      else []
    if blocked.isEmpty then vs else
      project p fuel (vs.map fun (k,v) => (k, if blocked.contains k then false else v))

def targetStep (p : Program) (blocks : List Bytes) (x : Frame) : Option Scan := do
  let req ← blocks.zipIdx.mapM fun (b,i) => do
    let j ← decode p.inputs.length i b
    let sample ← (samples x)[j]?
    let (ok,value) := match sample with
      | .low => (true,false)
      | .high => (true,true)
      | .fault => (false,true)
    return if ok then value else false
  let vs := p.outputs.zip req
  return ⟨req, (project p (vs.length+1) vs).map Prod.snd⟩

def safeScan (p : Program) (s : Scan) : Bool :=
  s.safe.length == p.outputs.length && s.requested.length == p.outputs.length &&
  (s.safe.zip s.requested).all (fun (b,a) => !b || a) &&
  p.rules.all (fun r =>
    let a := onAt s.safe r.lhs
    let b := onAt s.safe r.rhs
    if r.mutex then !(a && b) else !a || b)

def Preserves (src gfb : Bytes) (p : Program) (blocks : List Bytes) : Prop :=
  valid p = true ∧ src = document p ∧ blocks.length = p.outputs.length ∧
  gfb = moduleBytes p blocks ∧
  (∀ f : Rule → Bool, (encodedRules p.rules).all f = p.rules.all f) ∧
  ∀ xs : List Frame,
    xs.mapM (targetStep p blocks) = some (xs.map (sourceStep p)) ∧
    (xs.map (sourceStep p)).all (safeScan p) = true

theorem histories (p : Program) (blocks : List Bytes)
    (step : ∀ x, targetStep p blocks x = some (sourceStep p x) ∧
      safeScan p (sourceStep p x) = true) (xs : List Frame) :
    xs.mapM (targetStep p blocks) = some (xs.map (sourceStep p)) ∧
    (xs.map (sourceStep p)).all (safeScan p) = true := by
  induction xs with
  | nil => exact ⟨rfl,rfl⟩
  | cons x xs ih =>
    simp [List.mapM_cons, (step x).1, (step x).2, ih.1, ih.2]

end GFB30Safety
