# Reproducible R environment for the pedprobr leg of compare.py.
#
# Usage (from the repo root):
#   nix --extra-experimental-features "nix-command flakes" shell --impure \
#     -f validation/external/r-env.nix --command \
#     python3 validation/external/compare.py --pedprobr
#
# `--impure` is needed only for builtins.currentSystem.
#
# Pinned to the nixpkgs revision the recorded run used, so the R and pedprobr
# versions do not drift with the user's channel:
#   1e69be93f90631933f1b6cb823bc985c152d2575
#   -> R 4.6.1, pedprobr 1.1.1, pedtools 2.11.0
let
  pkgs = import (builtins.fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/1e69be93f90631933f1b6cb823bc985c152d2575.tar.gz";
  }) { };
in
pkgs.rWrapper.override { packages = [ pkgs.rPackages.pedprobr ]; }
