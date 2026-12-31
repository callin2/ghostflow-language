namespace GFB30Bool
set_option maxRecDepth 32768
set_option maxHeartbeats 8000000

-- The bridge includes the same definitions used by the earlier standalone proofs.
-- @source-reader

inductive Expr where
  | lit (value : Bool)
  | old | candidate
  | sample (fallback : Bool)
  | neg (e : Expr)
  | both (l r : Expr)
  | either (l r : Expr)
  | branch (c y n : Expr)
  deriving DecidableEq

structure Ports where
  name : List Nat
  sensor : Option (List Nat)
  state : List Nat
  initial : Bool
  output : List Nat
  deriving DecidableEq

structure Program (α : Type) where
  ports : Ports
  update : α
  request : α
  deriving DecidableEq

abbrev Source := Program Expr
abbrev Target := Program (List Nat)

def resolve (p : Ports) (allowNext : Bool) : SurfaceExpr → Option Expr
  | .literal b => some (.lit b)
  | .oldName s => if ascii s = p.state then some .old else none
  | .candidateName s => if allowNext && ascii s == p.state then some .candidate else none
  | .recovered s b => if some (ascii s) = p.sensor then some (.sample b) else none
  | .neg e => Expr.neg <$> resolve p allowNext e
  | .grouped e => resolve p allowNext e
  | .and l r => Expr.both <$> resolve p allowNext l <*> resolve p allowNext r
  | .or l r => Expr.either <$> resolve p allowNext l <*> resolve p allowNext r
  | .branch c y n => Expr.branch <$> resolve p allowNext c <*> resolve p allowNext y <*> resolve p allowNext n

def declarationName : Parser String := do
  let name ← readName
  expect ":"
  expect "Bool"
  pure name

def parseHeader : Parser (String × Option (List Nat)) := do
  expect "control"
  let name ← readName
  expect "{"
  let sensor ← if (← get).head? == some "input" then do
      expect "input"
      let s ← declarationName
      expect ";"
      pure (some (ascii s))
    else pure none
  pure (name, sensor)

def parsePorts : Parser (Ports × String × String) := do
  let (name, sensor) ← parseHeader
  expect "state"
  let state ← declarationName
  expect "="
  let initial ← if (← get).head? == some "true" then do expect "true"; pure true
    else do expect "false"; pure false
  expect ";"
  expect "output"
  let output ← declarationName
  expect ";"
  pure (⟨ascii name, sensor, ascii state, initial, ascii output⟩, state, output)

def parseProgram : Parser (Ports × SurfaceExpr × SurfaceExpr) := do
  let (ports, state, output) ← parsePorts
  expect state
  expect "'"
  expect "="
  let update ← expression 128 0
  expect ";"
  expect output
  expect "<-"
  let request ← expression 128 0
  expect ";"
  expect "}"
  pure (ports, update, request)

def readSource (raw : List Nat) : Option Source := do
  guard (raw.length ≤ 4096 && validUTF8 raw && !raw.contains 13)
  let marker :: text := lines raw | none
  guard (marker == ascii "<!-- ghostflow:gfb30 -->")
  let code ← extract false false text
  let tokens ← lex (code.length + 1) code
  let ((p, update, request), []) ← parseProgram tokens | none
  guard (!declarationHeads.any (fun k => [p.state, p.output].contains (ascii k)))
  guard (decide ((p.sensor.toList ++ [p.state, p.output]).Nodup))
  pure ⟨p, ← resolve p false update, ← resolve p true request⟩

namespace Wire
-- @module-primitives
-- @module-reader

-- readName limits wire fields (including generated rails) to 128 ASCII
-- bytes. Apply the stricter declaration rule only to user-chosen names.
def userName (field : List Nat) : Bool :=
  identifier field && isName (tokenString field)

def rail (label sensor : List Nat) (tag : Nat) : Reader Unit := do
  let field ← readName
  let ty ← readByte
  require (field = label ++ sensor ∧ ty = tag)

def readHeader : Reader (List Nat × Option (List Nat)) := do
  let header ← readBytes 7
  require (header = [71,70,66,49,30,0,0])
  let name ← readName
  require (userName name = true)
  let version ← readU32
  require (version = 1)
  let count ← readU16
  let sensor ← if count = 0 then pure none else do
    require (count = 3)
    let field ← readName
    let tag ← readByte
    let label := ascii "__gf_sensor_value_"
    let s := field.drop label.length
    require (field = label ++ s ∧ userName s = true ∧ tag = 1)
    rail (ascii "__gf_sensor_ok_") s 1
    rail (ascii "__gf_sensor_fault_") s 2
    pure (some s)
  pure (name, sensor)

def readStrategy : Reader (List Nat × Bool × List Nat) := do
  require ((← readU16) = 1)
  let (state, initial) ← readState
  require (userName state = true)
  require ((← readU16) = 1)
  require ((← readName) = ascii "control")
  require ((← readU32) = 0)
  let query ← readBlob
  pure (state, initial, query)

def readModule : Reader Target := do
  let (name, sensor) ← readHeader
  let (state, initial, query) ← readStrategy
  require ((← readU16) = 1)
  require ((← readU16) = 0)
  let update ← readBlob
  require ((← readU16) = 1)
  let output ← readName
  require (userName output = true)
  require (declarationHeads.any (fun k => [state, output].contains (ascii k)) = false)
  require ((sensor.toList ++ [state, output]).Nodup)
  require (query = [1] ++ string (ascii "actuator") ++ string output ++ [1,2,1,0])
  require ((← readByte) = 1)
  let request ← readBlob
  require ((← readU16) = 0)
  pure ⟨⟨name, sensor, state, initial, output⟩, update, request⟩

def load (raw : List Nat) : Option Target := do
  guard (raw.all (· < 256))
  let (t, []) ← readModule raw | none
  pure t

-- @machine-types
-- @readings
-- @step
-- @execute

def numbers : NumberOps Nat := ⟨id, fun x y => some (x + y), some⟩

def run (input : List (Value Nat)) (old : Bool) (next : Option Bool)
    (code : List Nat) : Option Bool := do
  let (value, _) ← execute numbers code input [.bool old]
    (next.map fun b => [.bool b]) 128 (code.length + 1) ⟨0, [], []⟩
  pure value
end Wire

open Wire

-- Reconstruct every instruction, including branches not taken and recover site IDs.
def jump (c y n : List Nat) : List Nat :=
  c ++ [30] ++ u16 (y.length + 3) ++ y ++ [31] ++ u16 n.length ++ n

def bit (b : Bool) : List Nat := [1, if b then 1 else 0]

def encode : Expr → Nat → List Nat × Nat
  | .lit b, i => (bit b, i+1)
  | .old, i => ([4,0,0], i+1)
  | .candidate, i => ([5,0,0], i+1)
  | .sample b, i =>
    (jump [3,1,0] [3,0,0] (bit b) ++
      jump [3,1,0] [32] [3,2,0,33,19] ++
      jump [3,1,0] [32] [33] ++ [56] ++ u32 (i+2), i+4)
  | .neg e, i =>
    let (x,j) := encode e i
    (x ++ [10], j+1)
  | .both l r, i =>
    let (a,j) := encode l i
    let (b,k) := encode r j
    (jump a b (bit false), k+1)
  | .either l r, i =>
    let (a,j) := encode l i
    let (b,k) := encode r j
    (jump a (bit true) b, k+1)
  | .branch c y n, i =>
    let (a,j) := encode c i
    let (b,k) := encode y j
    let (d,m) := encode n k
    (jump a b d, m+1)

def expected (s : Source) : Target :=
  let (update, j) := encode s.update (if s.ports.sensor.isSome then 5 else 4)
  ⟨s.ports, update, (encode s.request (j+1)).1⟩

abbrev Frame := Reading × Bool
abbrev Observation := Bool × Bool

def eval (x : Reading) (old next : Bool) : Expr → Bool
  | .lit b => b
  | .old => old
  | .candidate => next
  | .sample b => match x with | .healthy v => v | .fault _ => b
  | .neg e => !eval x old next e
  | .both l r => eval x old next l && eval x old next r
  | .either l r => eval x old next l || eval x old next r
  | .branch c y n => if eval x old next c then eval x old next y else eval x old next n

def sourceStep (s : Source) (old : Bool) (x : Frame) : Observation :=
  let next := eval x.1 old old s.update
  (next, eval x.1 old next s.request)

def targetStep (t : Target) (old : Bool) (x : Frame) : Option Observation := do
  let inputs := if t.ports.sensor.isSome then rails numbers x.1 x.2 else []
  let next ← run inputs old none t.update
  let request ← run inputs old (some next) t.request
  pure (next, request)

def sourceRun (s : Source) (old : Bool) : List Frame → List Observation
  | [] => []
  | x :: xs => let o := sourceStep s old x; o :: sourceRun s o.1 xs

def targetRun (t : Target) (old : Bool) : List Frame → Option (List Observation)
  | [] => some []
  | x :: xs => do
    let o ← targetStep t old x
    pure (o :: (← targetRun t o.1 xs))

def sourceTrace (raw : List Nat) (xs : List Frame) : Option (List Observation) := do
  let s ← readSource raw
  pure (sourceRun s s.ports.initial xs)

def targetTrace (raw : List Nat) (xs : List Frame) : Option (List Observation) := do
  let t ← load raw
  targetRun t t.ports.initial xs

theorem histories (s : Source) (t : Target)
    (one : ∀ old x, targetStep t old x = some (sourceStep s old x))
    (old : Bool) (xs : List Frame) :
    targetRun t old xs = some (sourceRun s old xs) := by
  induction xs generalizing old with
  | nil => rfl
  | cons x xs ih => simp [targetRun, sourceRun, one, ih]

def Preserves (source bytes : List Nat) : Prop :=
  ∃ s t, readSource source = some s ∧ load bytes = some t ∧ t = expected s ∧
    ∀ xs, targetTrace bytes xs = sourceTrace source xs ∧ (sourceTrace source xs).isSome = true

theorem certify {source bytes : List Nat} {s : Source} {t : Target}
    (parsed : readSource source = some s) (loaded : load bytes = some t)
    (exactBytes : t = expected s)
    (one : ∀ old x, targetStep t old x = some (sourceStep s old x)) :
    Preserves source bytes := by
  refine ⟨s, t, parsed, loaded, exactBytes, ?_⟩
  intro xs
  have same : t.ports = s.ports := by rw [exactBytes]; rfl
  simp [sourceTrace, targetTrace, parsed, loaded, same, histories s t one]

end GFB30Bool
