#!/usr/bin/env Rscript
# Cross-check the GenPed solver against pedprobr, the established R
# implementation of pedigree likelihoods from the pedsuite (Elston-Stewart
# peeling, with loop breaking and X-linked support).
#
# The comparison is only possible where the GenPed phenotype model reduces to
# plain genotype conditioning, i.e. full penetrance, no phenocopies, no de novo
# mutation: then P(affected | genotype) is 0 or 1 and the phenotype factor is
# exactly "this person's genotype is (not) in this set". That is expressed here
# as a partial marker genotype on a two-allele marker, with the disease allele
# "2" at frequency q -- the same q the solver uses for its founder prior.
#
# Usage:
#   Rscript pedprobr_check.R PERSONS.csv TARGET_ID Q
#
# PERSONS.csv columns: id,father,mother,sex,affected
#   father/mother: parent id, or empty for a founder
#   sex:           1 male, 2 female
#   affected:      1, 0, or empty (not recorded)
#
# Output, one line per result (modes are the four pedprobr can express):
#   version R <..> pedprobr <..> pedtools <..>
#   z <mode> <likelihood>
#   p <mode> <id> <genotype> <probability>
#
# Autosomal genotypes are written "1/1", "1/2", "2/2"; X-linked males are
# hemizygous, "1" or "2". The Python caller maps these to solver genotype names.

suppressPackageStartupMessages({
  library(pedtools)
  library(pedprobr)
})

args <- commandArgs(trailingOnly = TRUE)
if (length(args) < 3L) {
  stop("usage: pedprobr_check.R PERSONS.csv TARGET_ID Q")
}
persons_file <- args[[1]]
target <- args[[2]]
q <- as.numeric(args[[3]])

d <- read.csv(persons_file, stringsAsFactors = FALSE, colClasses = "character")
d$affected <- ifelse(is.na(d$affected) | d$affected == "", NA, as.integer(d$affected))
d$father[is.na(d$father)] <- "0"
d$mother[is.na(d$mother)] <- "0"
d$father[d$father == ""] <- "0"
d$mother[d$mother == ""] <- "0"
d$sex <- as.integer(d$sex)

x <- ped(id = d$id, fid = d$father, mid = d$mother, sex = d$sex)

cat(sprintf("version R %s pedprobr %s pedtools %s\n",
            getRversion(),
            as.character(packageVersion("pedprobr")),
            as.character(packageVersion("pedtools"))))

modes <- c("AutosomalDominant", "AutosomalRecessive",
           "XLinkedDominant", "XLinkedRecessive")

# The partial genotype of one person under one mode, from the phenotype.
# NA means no phenotype was recorded, so no conditioning.
partial_genotype <- function(mode, sex, affected) {
  if (is.na(affected)) return(NA_character_)
  affected <- affected == 1L
  xlinked <- startsWith(mode, "XLinked")
  dominant <- mode %in% c("AutosomalDominant", "XLinkedDominant")
  if (!xlinked) {
    if (dominant) return(if (affected) "2/-" else "1/1")
    return(if (affected) "2/2" else "1/-")
  }
  if (sex == 1L) {                       # hemizygous male
    return(if (affected) "2" else "1")
  }
  if (dominant) return(if (affected) "2/-" else "1/1")
  if (affected) "2/2" else "1/-"
}

for (mode in modes) {
  xlinked <- startsWith(mode, "XLinked")
  geno <- vapply(seq_len(nrow(d)),
                 function(i) partial_genotype(mode, d$sex[i], d$affected[i]),
                 character(1))
  m <- marker(x, geno = geno, alleles = c("1", "2"), afreq = c(1 - q, q),
              chrom = if (xlinked) "X" else NA)
  z <- likelihood(x, m)
  cat(sprintf("z %s %.17g\n", mode, z))
  if (nzchar(target) && z > 0) {
    dist <- tryCatch(
      oneMarkerDistribution(x, ids = target, marker = m, verbose = FALSE),
      error = function(e) NULL
    )
    if (!is.null(dist)) {
      for (g in names(dist)) {
        cat(sprintf("p %s %s %s %.17g\n", mode, target, g, dist[[g]]))
      }
    }
  }
}
