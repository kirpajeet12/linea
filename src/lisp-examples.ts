// Example AutoLISP routines shipped with Linea (LISP tab > Examples). Plain AutoLISP:
// the same file runs in AutoCAD, BricsCAD and Linea.
export const EXAMPLES_LSP = `;;; linea-examples.lsp  -  sample AutoLISP commands for Linea
;;; Type the command name (BOX, HOLES, STAIRS, LCOUNT, NUMBER) at the command line.

;; BOX: rectangle with an inner frame
(defun c:box (/ p1 p2 w)
  (setq p1 (getpoint "\\nFirst corner: "))
  (setq p2 (getcorner p1 "\\nOther corner: "))
  (initget 7)
  (setq w (getdist "\\nFrame width: "))
  (command "_.rectang" p1 p2)
  (command "_.rectang"
    (list (+ (min (car p1) (car p2)) w) (+ (min (cadr p1) (cadr p2)) w))
    (list (- (max (car p1) (car p2)) w) (- (max (cadr p1) (cadr p2)) w)))
  (princ))

;; HOLES: a grid of circles (bolt pattern, columns, piles...)
(defun c:holes (/ base rows cols dx dy r i j)
  (setq base (getpoint "\\nLower-left hole center: "))
  (initget 7) (setq rows (getint "\\nRows: "))
  (initget 7) (setq cols (getint "\\nColumns: "))
  (initget 7) (setq dx (getdist base "\\nSpacing: "))
  (setq dy dx)
  (initget 7) (setq r (getdist "\\nHole radius: "))
  (setq i 0)
  (repeat rows
    (setq j 0)
    (repeat cols
      (entmake (list '(0 . "CIRCLE")
                     (list 10 (+ (car base) (* j dx)) (+ (cadr base) (* i dy)) 0.0)
                     (cons 40 r)))
      (setq j (1+ j)))
    (setq i (1+ i)))
  (princ (strcat "\\n" (itoa (* rows cols)) " holes drawn."))
  (princ))

;; STAIRS: a stair profile from a start point, rise, going and number of steps
(defun c:stairs (/ p n rise run pts)
  (setq p (getpoint "\\nBottom of the stair: "))
  (initget 7) (setq n (getint "\\nNumber of risers: "))
  (initget 7) (setq rise (getreal "\\nRiser height: "))
  (initget 7) (setq run (getreal "\\nTread depth: "))
  (setq pts (list p))
  (repeat n
    (setq p (list (car p) (+ (cadr p) rise)))   (setq pts (cons p pts))
    (setq p (list (+ (car p) run) (cadr p)))    (setq pts (cons p pts)))
  (command "_.pline")
  (foreach q (reverse pts) (command q))
  (command "")
  (princ (strcat "\\nTotal rise " (rtos (* n rise) 2 0) ", total going " (rtos (* n run) 2 0)))
  (princ))

;; LCOUNT: count objects on every layer
(defun c:lcount (/ lay ss)
  (setq lay (tblnext "LAYER" T))
  (while lay
    (setq ss (ssget "X" (list (cons 8 (cdr (assoc 2 lay))))))
    (princ (strcat "\\n  " (cdr (assoc 2 lay)) ": " (itoa (if ss (sslength ss) 0))))
    (setq lay (tblnext "LAYER")))
  (princ))

;; NUMBER: click points to place 1, 2, 3 ... (Enter to stop)
(defun c:number (/ n p h)
  (setq n 1 h (getvar "TEXTSIZE"))
  (while (setq p (getpoint (strcat "\\nPlace " (itoa n) " (Enter to stop): ")))
    (entmake (list '(0 . "TEXT") (cons 10 p) (cons 40 h) (cons 1 (itoa n))))
    (setq n (1+ n)))
  (princ))

(princ "\\nLoaded: BOX, HOLES, STAIRS, LCOUNT, NUMBER")
(princ)
`;
