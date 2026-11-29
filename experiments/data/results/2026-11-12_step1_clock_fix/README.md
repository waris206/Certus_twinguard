# Step 1 (12 Nov 2026): correctness fixes after the 11 Nov audit

- `model_comparison.csv`: the engine rows on N-BaIoT, 115 columns, 9 devices. Attack rows now follow
  the normal test on the clock; the rewind is removed from `experiments/compare_models.py`.
  - engine: 0.656 AUC, 0.762 over the first 900 rows, 9/80 episodes flagged within 900 rows, FPR 0.37%
  - flow test: 0.650, 0.894, 55/80, FPR 5.8%
  - hybrid, 1 column: 0.674, 0.861, 24/80, FPR 3.3%
  - hybrid, 115 columns: 0.691, 0.824, 40/80, FPR 3.8%
- `nb_rewound_protocol_with_guard.json`: the old rewound protocol (the audit's `nb_harness.py --clock
  restart`) on the guarded engine gives 0.6564. It was 0.709 before the guard, so the 0.709 was the
  artefact.
- `regression_camera_lab_household/`: the camera (hybrid off and on), the lab day and the household
  comparison on the guarded engine. All identical to the paper and the 11 Nov results.
