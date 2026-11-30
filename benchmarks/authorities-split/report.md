# Authorities split benchmark — Beaver native splitter vs ALR gold

Run 2026-11-30T00:29:29Z · gold root `C:\Users\elias\Desktop\Martys Qote Verifier\ALR-Quote-Verifier` · lane: deterministic (native addon, no model).

## Scorecard

| gold file | cases | strict exact | tolerant exact | count | undersplit | oversplit | span P | span R | span F1 | char-neutral |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fast_split_manual_gold.jsonl | 405 | 69.6% | 69.6% | 72.8% | 110 | 0 | 81.6% | 69.1% | 74.9% | 100.0% |
| fast_split_gold_all.jsonl | 433 | 70.0% | 70.0% | 73.2% | 116 | 0 | 81.7% | 69.5% | 75.1% | 100.0% |

`strict exact` = produced partition equals the canonical gold partition after whitespace/trailing-semicolon normalization. `tolerant exact` additionally accepts any `acceptable_partitions` entry, but only when the split is character-neutral (ALR's rule). `span P/R/F1` matches produced parts against gold parts as multisets of normalized text. `char-neutral` is ALR's `core_loss_gain_neutral`.

## Pinpoint lane (`field_gold_provisional.jsonl`)

| metric | value |
| --- | --- |
| gold parts scored | 545 |
| parts whose gold has pinpoints | 396 |
| first paragraph/section fragment matches | 96.1% |
| page pinpoints match (range endpoints) | 96.1% |
| all pinpoints match (range endpoints) | 89.0% |
| parts with gold pinpoints where Beaver found any | 96.2% |
| parts with no gold pinpoint where Beaver emitted one | 8 |

## Failure taxonomy (fast_split_manual_gold.jsonl)

| outcome | cases | share |
| --- | --- | --- |
| exact | 282 | 69.6% |
| collapsed to one part (no second anchor found) | 75 | 18.5% |
| partial undersplit (some anchors found) | 35 | 8.6% |
| oversplit | 0 | 0.0% |
| right part count, wrong boundary | 13 | 3.2% |

## Detection coverage per authority family

One gold citation in, does the native detector anchor on it at all? Families at 0% cannot be split apart from their neighbours at any boundary rule.

| kind (ALR field gold) | gold parts | citation hit | supra/ibid only | anchored |
| --- | --- | --- | --- | --- |
| case | 195 | 136 | 58 | 99.5% |
| other | 131 | 16 | 106 | 93.1% |
| journal | 104 | 86 | 17 | 99.0% |
| book | 53 | 32 | 21 | 100.0% |
| statute | 24 | 12 | 11 | 95.8% |
| essay_collection | 20 | 18 | 2 | 100.0% |
| non_parliamentary | 10 | 10 | 0 | 100.0% |
| parliamentary_paper | 8 | 3 | 4 | 87.5% |

## Worst 20 misses (fast_split_manual_gold.jsonl)

### 1. manual-0315 (Inputs\CHECKED_EDITS\[CHECKED] 1_63-4_KONING-REID-BAKER_[Download_And_Edit_Me].xlsx)
- expected 7 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part
- footnote: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3. The Alberta Labour Relations Board primarily applies the Labour Relations Code. Ontario tribunals apply relevant statutes including the Labour Relations Act, the Employment…`
- gold[0]: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3.`
- gold[1]: `The Alberta Labour Relations Board primarily applies the Labour Relations Code.`
- gold[2]: `Ontario tribunals apply relevant statutes including the Labour Relations Act,`
- gold[3]: `the Employment Standards Act, 2000 [ESA],`
- gold[4]: `the Employment Protection for Foreign Nationals Act, 2009 (EPFNA),`
- gold[5]: `the Workplace Safety and Insurance Act, 1997 [WSIA],`
- gold[6]: `and the Occupational Health and Safety Act, 1990 [OHSA].`
- beaver[0]: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3. Th…`

### 2. manual-0363 (Inputs\CHECKED_EDITS\_8_[CHECKED] 1_63-4_KONING-REID-BAKER_[Download_And_Edit_Me].xlsx)
- expected 8 part(s), produced 2 — **undersplit**; core loss 0, gain 0; tags: multi_part
- footnote: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3. The Alberta Labour Relations Board primarily applies the Labour Relations Code. Ontario tribunals apply relevant statutes including the Labour Relations Act, the Employment…`
- gold[0]: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3.`
- gold[1]: `The Alberta Labour Relations Board primarily applies the Labour Relations Code.`
- gold[2]: `Ontario tribunals apply relevant statutes including the Labour Relations Act,`
- gold[3]: `the Employment Standards Act, 2000 [ESA],`
- gold[4]: `the Employment Protection for Foreign Nationals Act, 2009 (EPFNA),`
- gold[5]: `the Workplace Safety and Insurance Act, 1997 [WSIA],`
- gold[6]: `and the Occupational Health and Safety Act, 1990 [OHSA].`
- gold[7]: `For a completely unrelated article, see Kerry Wilkins, “So You Want to Implement UNDRIP... Special Issue: British Columbia's Declaration on the Rights…`
- beaver[0]: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3. Th…`
- beaver[1]: `For a completely unrelated article, see Kerry Wilkins, “So You Want to Implement UNDRIP... Special Issue: British Columbia's Declaration on the Rights…`

### 3. manual-0423 (Inputs\CHECKED_EDITS\_7_[CHECKED] 1_63-4_KONING-REID-BAKER_[Download_And_Edit_Me].xlsx)
- expected 8 part(s), produced 2 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker
- footnote: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3. The Alberta Labour Relations Board primarily applies the Labour Relations Code. Ontario tribunals apply relevant statutes including the Labour Relations Act, the Employment…`
- gold[0]: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3.`
- gold[1]: `The Alberta Labour Relations Board primarily applies the Labour Relations Code.`
- gold[2]: `Ontario tribunals apply relevant statutes including the Labour Relations Act,`
- gold[3]: `the Employment Standards Act, 2000 [ESA],`
- gold[4]: `the Employment Protection for Foreign Nationals Act, 2009 (EPFNA),`
- gold[5]: `the Workplace Safety and Insurance Act, 1997 [WSIA],`
- gold[6]: `and the Occupational Health and Safety Act, 1990 [OHSA].`
- gold[7]: `For a completely unrelated article, see Kerry Wilkins, “So You Want to Implement UNDRIP... Special Issue: British Columbia's Declaration on the Rights…`
- beaver[0]: `Elizabeth Shilton & Kevin Banks, “The Changing Role of Labour Relations Boards in Canada: Key Research Questions for the 21st Century" (2014) at 3. Th…`
- beaver[1]: `For a completely unrelated article, see Kerry Wilkins, “So You Want to Implement UNDRIP... Special Issue: British Columbia's Declaration on the Rights…`

### 4. manual-0005 (1_64-1_Martin [Download and Edit Me].docx)
- expected 7 part(s), produced 3 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker, supra
- footnote: `Wagner (Re) (4 November 1966), (Barreau de Montréal), rev’d Wagner c Barreau de Montréal (28 November 1966), Montréal 723–178 (Qc SC), rev’d Barreau (Montréal) c Wagner (1967), [1968] BR 235 (CA). These decisions are discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at 31-39, and republished alon…`
- gold[0]: `Wagner (Re) (4 November 1966), (Barreau de Montréal),`
- gold[1]: `rev’d Wagner c Barreau de Montréal (28 November 1966), Montréal 723–178 (Qc SC),`
- gold[2]: `rev’d Barreau (Montréal) c Wagner (1967), [1968] BR 235 (CA).`
- gold[3]: `These decisions are discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at 31-39,`
- gold[4]: `and republished alongside unofficial English translations in Andrew Flavelle Martin, “The Lawyer’s Professional Duty to Encourage Respect for – And to…`
- gold[5]: `Law Society of Yukon v Kimmerly, [1988] LSDD no 1 (Yk LS),`
- gold[6]: `discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at 39-41.`
- beaver[0]: `Wagner (Re) (4 November 1966), (Barreau de Montréal), rev’d Wagner c Barreau de Montréal (28 November 1966), Montréal 723–178 (Qc SC), rev’d Barreau (…`
- beaver[1]: `These decisions are discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at 31-39, and republished alongside unofficial English tr…`
- beaver[2]: `Law Society of Yukon v Kimmerly, [1988] LSDD no 1 (Yk LS), discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at 39-41.`

### 5. manual-0045 (62-2 Dylan - FINAL (unedited) SUBMISSION.docx)
- expected 8 part(s), produced 4 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker
- footnote: `Sonja Puzic, “Woman charged in Toronto dog attack previously deemed 'irresponsible' pet owner”ng Dogs" (2020) 21:1 Nev LJ 117 at sued a pardon to a dog, even though it was care-giving.holders if not persons, man offenders Mar 28, 2024, Canadian Press online: <https://www.thecanadianpressnews.ca/ontario/woman-charged-in…`
- gold[0]: `Sonja Puzic, “Woman charged in Toronto dog attack previously deemed 'irresponsible' pet owner”`
- gold[1]: `ng Dogs" (2020) 21:1 Nev LJ 117 at sued a pardon to a dog, even though it was care-giving.holders if not persons, man offenders`
- gold[2]: `Mar 28, 2024, Canadian Press online: <https://www.thecanadianpressnews.ca/ontario/woman-charged-in-toronto-dog-attack-previously-deemed-irresponsible-…`
- gold[3]: `Kiana Ferreira, “Off-leash dog attack kills dog, injures owner in Hamilton” July 27, 2024, CHCH news online: <https://www.chch.com/off-leash-dog-attac…`
- gold[4]: `Don Mitchell “Victim of Burlington, Ont. dog attack dies in hospital: police” June 22, 2023, Global News, online: <https://globalnews.ca/news/9786475/…`
- gold[5]: `CBC News, “Boy, 14, seriously injured in off-leash dog attack in Toronto school yard” May 17, 2023, CBC online: <https://www.cbc.ca/news/canada/toront…`
- gold[6]: `Dominik Kurek, “Canada Post mail carriers, dogs, bites and unwanted interactions across Canada: What the company asks owners to keep in mind” August 2…`
- gold[7]: `Rachel Watts, “Quebec woman mauled in dog attack wins $460K civil case against small town and owner” May 17, 2024 CBC News online: <https://www.cbc.ca…`
- beaver[0]: `Sonja Puzic, “Woman charged in Toronto dog attack previously deemed 'irresponsible' pet owner”ng Dogs" (2020) 21:1 Nev LJ 117 at sued a pardon to a do…`
- beaver[1]: `Don Mitchell “Victim of Burlington, Ont. dog attack dies in hospital: police” June 22, 2023, Global News, online: <https://globalnews.ca/news/9786475/…`
- beaver[2]: `CBC News, “Boy, 14, seriously injured in off-leash dog attack in Toronto school yard” May 17, 2023, CBC online: <https://www.cbc.ca/news/canada/toront…`
- beaver[3]: `Rachel Watts, “Quebec woman mauled in dog attack wins $460K civil case against small town and owner” May 17, 2024 CBC News online: <https://www.cbc.ca…`

### 6. manual-0006 (1_64-1_Martin [Download and Edit Me].docx)
- expected 3 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker, supra
- footnote: `Law Society of Alberta v Madu, 2024 ABLS 20 [Madu], discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at xi-xiii, penalty at 2025 ABLS 11 [Madu penalty].`
- gold[0]: `Law Society of Alberta v Madu, 2024 ABLS 20 [Madu],`
- gold[1]: `discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at xi-xiii,`
- gold[2]: `penalty at 2025 ABLS 11 [Madu penalty].`
- beaver[0]: `Law Society of Alberta v Madu, 2024 ABLS 20 [Madu], discussed in Martin, Legal Ethics and the Attorney General, supra note 2 at xi-xiii, penalty at 20…`

### 7. manual-0027 (1_64-1_Martin [Download and Edit Me].docx)
- expected 3 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: ibid, multi_part, review_marker
- footnote: `See ibid at 28-31, quoting at 38 from British Columbia v Imperial Tobacco Canada Ltd, 2005 SCC 49 at para 66, Major J for the Court: “in a constitutional democracy such as ours, protection from legislation that some might view as unjust or unfair properly lies not in the amorphous underlying principles of the Constitut…`
- gold[0]: `See ibid at 28-31, quoting at 38 from`
- gold[1]: `British Columbia v Imperial Tobacco Canada Ltd, 2005 SCC 49 at para 66, Major J for the Court: “in a constitutional democracy such as ours, protection…`
- gold[2]: `Dodek argues that there should be constitutional constraints stemming from democratic rights under section 3 of the Canadian Charter of Rights and Fre…`
- beaver[0]: `See ibid at 28-31, quoting at 38 from British Columbia v Imperial Tobacco Canada Ltd, 2005 SCC 49 at para 66, Major J for the Court: “in a constitutio…`

### 8. manual-0038 (1_64-1_Martin [Download and Edit Me].docx)
- expected 3 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part
- footnote: `Thanks to a reviewer on this point. On the duty of the Attorney General to the public interest, see above note 26 and accompanying text and below note 102 and accompanying text.`
- gold[0]: `Thanks to a reviewer on this point.`
- gold[1]: `On the duty of the Attorney General to the public interest, see above note 26 and accompanying text`
- gold[2]: `and below note 102 and accompanying text.`
- beaver[0]: `Thanks to a reviewer on this point. On the duty of the Attorney General to the public interest, see above note 26 and accompanying text and below note…`

### 9. manual-0059 (62-2 Dylan - FINAL (unedited) SUBMISSION.docx)
- expected 6 part(s), produced 4 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker
- footnote: `See François Jaquet, “Is Speciesism Wrong by Definition?” (2019) 32 Journal of Agricultural and Environmental Ethics 447 at 448, 456 [Jaquet 1], François Jaquet, “What’s Wrong with Speciesism” (2020) The Journal of Value Inquiry at 1 [Jaquet 2]; Lucius Caviola, “The Moral Standing of Animals: Towards a Psychology of …`
- gold[0]: `See François Jaquet, “Is Speciesism Wrong by Definition?” (2019) 32 Journal of Agricultural and Environmental Ethics 447 at 448, 456 [Jaquet 1],`
- gold[1]: `François Jaquet, “What’s Wrong with Speciesism” (2020) The Journal of Value Inquiry at 1 [Jaquet 2]`
- gold[2]: `Lucius Caviola, “The Moral Standing of Animals: Towards a Psychology of Speciesism” (2019) 116:6 Journal of Personality and Social Psychology 1011 at …`
- gold[3]: `Oscar Horta “What is Speciesism?” (2010) 23 J Agric Environ Ethics 243–266`
- gold[4]: `and Oscar Horta 2022, “Speciesism” (2002) Oxford Public Philosophy, online: <https://plato.stanford.edu/entries/moral-animal/>`
- gold[5]: `Emer O’Hagan, “Animals, Agency, and Obligation in Kantian Ethics” (2009) 35:4 Social Theory and Practice 531 at 533, 554.`
- beaver[0]: `See François Jaquet, “Is Speciesism Wrong by Definition?” (2019) 32 Journal of Agricultural and Environmental Ethics 447 at 448, 456 [Jaquet 1], Fran…`
- beaver[1]: `Lucius Caviola, “The Moral Standing of Animals: Towards a Psychology of Speciesism” (2019) 116:6 Journal of Personality and Social Psychology 1011 at …`
- beaver[2]: `Oscar Horta “What is Speciesism?” (2010) 23 J Agric Environ Ethics 243–266 and Oscar Horta 2022, “Speciesism” (2002) Oxford Public Philosophy, online:…`
- beaver[3]: `Emer O’Hagan, “Animals, Agency, and Obligation in Kantian Ethics” (2009) 35:4 Social Theory and Practice 531 at 533, 554.`

### 10. manual-0169 (62-2 Sun - Updated Unedited Final Submission.docx)
- expected 6 part(s), produced 4 — **undersplit**; core loss 0, gain 0; tags: multi_part, signal, supra
- footnote: `See e.g. Barry Barton, “Notes of Cases”, Case Comment on The Queen v Tener, [1985] 1 SCR 533, (1987) 66 Can B Rev 145 at 149; Allen, “Commonwealth Constitutions and the Right Not to be Deprived of Property”, supra note 44 at 824-25; Warchuk, supra note 18 at 684 (“this power should be referred to as a common law right,…`
- gold[0]: `See e.g. Barry Barton, “Notes of Cases”,`
- gold[1]: `Case Comment on The Queen v Tener, [1985] 1 SCR 533,`
- gold[2]: `(1987) 66 Can B Rev 145 at 149`
- gold[3]: `Allen, “Commonwealth Constitutions and the Right Not to be Deprived of Property”, supra note 44 at 824-25`
- gold[4]: `Warchuk, supra note 18 at 684 (“this power should be referred to as a common law right, rather than a statutory presumption”)`
- gold[5]: `Lavoie, supra note 3 at 184 (“the simplest explanation for the result in Manitoba Fisheries is that there is a common law right to compensation”).`
- beaver[0]: `See e.g. Barry Barton, “Notes of Cases”, Case Comment on The Queen v Tener, [1985] 1 SCR 533, (1987) 66 Can B Rev 145 at 149`
- beaver[1]: `Allen, “Commonwealth Constitutions and the Right Not to be Deprived of Property”, supra note 44 at 824-25`
- beaver[2]: `Warchuk, supra note 18 at 684 (“this power should be referred to as a common law right, rather than a statutory presumption”)`
- beaver[3]: `Lavoie, supra note 3 at 184 (“the simplest explanation for the result in Manitoba Fisheries is that there is a common law right to compensation”).`

### 11. manual-0302 (Good\[CHECKED] 1_Quirouette_Batista_[Download-and-edit-me].xlsx)
- expected 3 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part, supra
- footnote: `Supra Ulmer and Johnson note 13 Ulmer and Kramer note 47 Eisenstein et al note 13.`
- gold[0]: `Supra Ulmer and Johnson note 13`
- gold[1]: `Ulmer and Kramer note 47`
- gold[2]: `Eisenstein et al note 13.`
- beaver[0]: `Supra Ulmer and Johnson note 13 Ulmer and Kramer note 47 Eisenstein et al note 13.`

### 12. manual-0311 (Inputs\CHECKED_EDITS\[CHECKED] 1_Quirouette_Batista_[Download-and-edit-me].xlsx)
- expected 3 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part
- footnote: `The “politics of waiting” act as a form of social control, with their disadvantaged clients learning to be “patients of the state” to access justice, since there is nothing else they can do. See: Javier Auyero, Patients of the State: The Politics of Waiting in Argentina (Durham: Duke University Press, 2012). As we disc…`
- gold[0]: `The “politics of waiting” act as a form of social control, with their disadvantaged clients learning to be “patients of the state” to access justice, …`
- gold[1]: `As we discuss later, this also evokes notions of how the process is the punishment (Feeley 1979),`
- gold[2]: `and how this is a core component of managerial justice (Kohler-Hausmann 2018).`
- beaver[0]: `The “politics of waiting” act as a form of social control, with their disadvantaged clients learning to be “patients of the state” to access justice, …`

### 13. manual-0327 (Good\[CHECKED] 1_AMPLEMAN-TREMBLAY_[Download_and_edit_me].xlsx)
- expected 5 part(s), produced 3 — **undersplit**; core loss 0, gain 0; tags: ibid, multi_part, supra
- footnote: `Ibid at 2. This assertion stemmed from Sheehy’s research, see Froc & Sheehy, supra note 5 at 277–278. Ashley indicated that their research showed significantly fewer cases of sexual assault between 1995 and 2020, but remarked that cases reported do not take into account the underreporting of this offence. Ashley, supra…`
- gold[0]: `Ibid at 2.`
- gold[1]: `This assertion stemmed from Sheehy’s research, see Froc & Sheehy, supra note 5 at 277–278. Ashley indicated that their research showed significantly f…`
- gold[2]: `Ashley, supra note 3, at 75–78.`
- gold[3]: `The rarity of the defence’s success, as highlighted by Ashley, is relied on in other academic studies (Tremblay, supra note 3 at 94)`
- gold[4]: `but contested in others (Froc & Sheehy, supra note 5 at 278) for not recognizing that the lack of resources for constitutional challenges taints the d…`
- beaver[0]: `Ibid at 2.`
- beaver[1]: `This assertion stemmed from Sheehy’s research, see Froc & Sheehy, supra note 5 at 277–278.`
- beaver[2]: `Ashley indicated that their research showed significantly fewer cases of sexual assault between 1995 and 2020, but remarked that cases reported do not…`

### 14. manual-0376 (Good\[CHECKED] 1_63-4_Singer-Smith_[Download-and-edit-me].xlsx)
- expected 9 part(s), produced 7 — **undersplit**; core loss 0, gain 0; tags: multi_part, signal
- footnote: `See e.g., James J, Bauer G, Peck R, Brennan D, Nussbaum N, "TRANSforming JUSTICE - Trans Legal Needs Assessment Ontario" (2018); Ashley, Florence, "Don't Be So Hateful: The Insufficiency of Anti-Discrimination and Hate Crime Laws in Improving Trans Well-Being" (2018) 68:1 UTLJ 1–36; Nora Butler Burke, "Double Punishmen…`
- gold[0]: `See e.g., James J, Bauer G, Peck R, Brennan D, Nussbaum N, "TRANSforming JUSTICE - Trans Legal Needs Assessment Ontario" (2018)`
- gold[1]: `Ashley, Florence, "Don't Be So Hateful: The Insufficiency of Anti-Discrimination and Hate Crime Laws in Improving Trans Well-Being" (2018) 68:1 UTLJ 1…`
- gold[2]: `Nora Butler Burke, "Double Punishment: Immigration Penalty and Migrant Trans Women Who Sell Sex" in Elya M Durisin, Emily van der Meulen & Chris Bruck…`
- gold[3]: `Samuel Singer, “Trans Rights Are Not Just Human Rights: Legal Strategies for Trans Justice” (2020) 35:2 Canadian Journal of Law and Society 293`
- gold[4]: `Samuel Singer, “Trans Competent Lawyering” in Joanna Radbord, (ed.), LGBTQ2 + Law: Practice Issues and Analysis, (Toronto: Emond Publishing, 2019)`
- gold[5]: `Irving, Dan & Nathan Hoo. “Doing Trans-Economic Justice: A Critique of Anti-Discrimination Laws and Inclusive Employment Policies” (2020) 35:2 Canadia…`
- gold[6]: `Baril, Alexandre et al. “Forgotten Wishes: End-of-Life Documents for Trans People with Dementia at the Margins of Legal Change” (2020) 35:2 Canadian J…`
- gold[7]: `Laidlaw, Leon. “Trans University Students’ Access to Facilities: The Limits of Accommodation” (2020) 35:2 Canadian Journal of Law and Society 269`
- gold[8]: `Hébert, William. “Trans Rights as Risks: On the Ambivalent Implementation of Canada’s Groundbreaking Trans Prison Reform” (2020) 35:2 Canadian Journal…`
- beaver[0]: `See e.g., James J, Bauer G, Peck R, Brennan D, Nussbaum N, "TRANSforming JUSTICE - Trans Legal Needs Assessment Ontario" (2018); Ashley, Florence, "Do…`
- beaver[1]: `Samuel Singer, “Trans Rights Are Not Just Human Rights: Legal Strategies for Trans Justice” (2020) 35:2 Canadian Journal of Law and Society 293`
- beaver[2]: `Samuel Singer, “Trans Competent Lawyering” in Joanna Radbord, (ed.), LGBTQ2 + Law: Practice Issues and Analysis, (Toronto: Emond Publishing, 2019)`
- beaver[3]: `Irving, Dan & Nathan Hoo. “Doing Trans-Economic Justice: A Critique of Anti-Discrimination Laws and Inclusive Employment Policies” (2020) 35:2 Canadia…`
- beaver[4]: `Baril, Alexandre et al. “Forgotten Wishes: End-of-Life Documents for Trans People with Dementia at the Margins of Legal Change” (2020) 35:2 Canadian J…`
- beaver[5]: `Laidlaw, Leon. “Trans University Students’ Access to Facilities: The Limits of Accommodation” (2020) 35:2 Canadian Journal of Law and Society 269`
- beaver[6]: `Hébert, William. “Trans Rights as Risks: On the Ambivalent Implementation of Canada’s Groundbreaking Trans Prison Reform” (2020) 35:2 Canadian Journal…`

### 15. manual-0393 (Good\[CHECKED] 1_AMPLEMAN-TREMBLAY_[Download_and_edit_me].xlsx)
- expected 4 part(s), produced 2 — **undersplit**; core loss 0, gain 0; tags: multi_part
- footnote: `Joaquin Velez Navarro, “The Creation of Evil: The Role of the Law in Shaping Beliefs on Drug Harm and Addiction” (2022) 49(1) Ohio NU L Rev 115. The international and Canadian regime of drug control may differ. For more information compare the Schedules of the Single Convention on Narcotic Drugs, 1961 as amended by the…`
- gold[0]: `Joaquin Velez Navarro, “The Creation of Evil: The Role of the Law in Shaping Beliefs on Drug Harm and Addiction” (2022) 49(1) Ohio NU L Rev 115. The i…`
- gold[1]: `For more information compare the Schedules of the Single Convention on Narcotic Drugs, 1961`
- gold[2]: `as amended by the 1972 Protocol amending the Single Convention on Narcotic Drugs, 1961, online: [perma.cc/G3L4–7FJ3]) at 26`
- gold[3]: `and the Canadian Controlled Drugs and Substances Act, S.C. 1996, c. 19 [CDSA].`
- beaver[0]: `Joaquin Velez Navarro, “The Creation of Evil: The Role of the Law in Shaping Beliefs on Drug Harm and Addiction” (2022) 49(1) Ohio NU L Rev 115. The i…`
- beaver[1]: `For more information compare the Schedules of the Single Convention on Narcotic Drugs, 1961 as amended by the 1972 Protocol amending the Single Conven…`

### 16. manual-0414 (Inputs\CHECKED_EDITS\[CHECKED] 1_AMPLEMAN-TREMBLAY_[Download_and_edit_me] (2).xlsx)
- expected 4 part(s), produced 2 — **undersplit**; core loss 0, gain 0; tags: multi_part
- footnote: `Joaquin Velez Navarro, “The Creation of Evil: The Role of the Law in Shaping Beliefs on Drug Harm and Addiction” (2022) 49(1) Ohio NU L Rev 115. The international and Canadian regime of drug control may differ. For more information compare the Schedules of the Single Convention on Narcotic Drugs, 1961 as amended by the…`
- gold[0]: `Joaquin Velez Navarro, “The Creation of Evil: The Role of the Law in Shaping Beliefs on Drug Harm and Addiction” (2022) 49(1) Ohio NU L Rev 115. The i…`
- gold[1]: `For more information compare the Schedules of the Single Convention on Narcotic Drugs, 1961`
- gold[2]: `as amended by the 1972 Protocol amending the Single Convention on Narcotic Drugs, 1961, online: [perma.cc/G3L4–7FJ3]) at 26`
- gold[3]: `and the Canadian Controlled Drugs and Substances Act, S.C. 1996, c. 19 [CDSA].`
- beaver[0]: `Joaquin Velez Navarro, “The Creation of Evil: The Role of the Law in Shaping Beliefs on Drug Harm and Addiction” (2022) 49(1) Ohio NU L Rev 115. The i…`
- beaver[1]: `For more information compare the Schedules of the Single Convention on Narcotic Drugs, 1961 as amended by the 1972 Protocol amending the Single Conven…`

### 17. manual-0002 (1_64-1_Martin [Download and Edit Me].docx)
- expected 2 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: supra
- footnote: `Legal Profession Act, RSA 2000, c L-8, s 49.2 [Legal Profession Act], as amended by Justice Statute Amendments Act, supra note 1.`
- gold[0]: `Legal Profession Act, RSA 2000, c L-8, s 49.2 [Legal Profession Act],`
- gold[1]: `as amended by Justice Statute Amendments Act, supra note 1.`
- beaver[0]: `Legal Profession Act, RSA 2000, c L-8, s 49.2 [Legal Profession Act], as amended by Justice Statute Amendments Act, supra note 1.`

### 18. manual-0004 (1_64-1_Martin [Download and Edit Me].docx)
- expected 2 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker, supra
- footnote: `Martin, Legal Ethics and the Attorney General, supra note 2 at 123-129, discussing Askin v Law Society of British Columbia, 2013 BCCA 233 [Askin], leave to appeal to SCC refused, 35463 (7 November 2013).`
- gold[0]: `Martin, Legal Ethics and the Attorney General, supra note 2 at 123-129,`
- gold[1]: `discussing Askin v Law Society of British Columbia, 2013 BCCA 233 [Askin], leave to appeal to SCC refused, 35463 (7 November 2013).`
- beaver[0]: `Martin, Legal Ethics and the Attorney General, supra note 2 at 123-129, discussing Askin v Law Society of British Columbia, 2013 BCCA 233 [Askin], lea…`

### 19. manual-0008 (1_64-1_Martin [Download and Edit Me].docx)
- expected 2 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: multi_part, review_marker, supra
- footnote: `Martin, Legal Ethics and the Attorney General, supra note 2 at 110-111, applying Canada (House of Commons) v Vaid, 2005 SCC 30.`
- gold[0]: `Martin, Legal Ethics and the Attorney General, supra note 2 at 110-111,`
- gold[1]: `applying Canada (House of Commons) v Vaid, 2005 SCC 30.`
- beaver[0]: `Martin, Legal Ethics and the Attorney General, supra note 2 at 110-111, applying Canada (House of Commons) v Vaid, 2005 SCC 30.`

### 20. manual-0009 (1_64-1_Martin [Download and Edit Me].docx)
- expected 2 part(s), produced 1 — **undersplit**; core loss 0, gain 0; tags: ibid, multi_part, review_marker
- footnote: `Ibid at 109-110, applying Krieger v Law Society of Alberta, 2002 SCC 65.`
- gold[0]: `Ibid at 109-110,`
- gold[1]: `applying Krieger v Law Society of Alberta, 2002 SCC 65.`
- beaver[0]: `Ibid at 109-110, applying Krieger v Law Society of Alberta, 2002 SCC 65.`

