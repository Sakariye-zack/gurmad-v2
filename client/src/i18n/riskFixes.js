// Risk fixes (items 6–10): money-received definition footnotes, cashout
// statement gate, money integrity card, portal activation code. English + Somali.
export const RISK_FIXES = {
  // Item 6 — one definition of "money received"
  'rf.received.label': { en: 'What counts as received?', so: 'Maxaa loo tiriyaa lacag la helay?' },
  'rf.received.body': {
    en: 'Money received = recorded payments in cash, ZAAD, eDahab or shillings — on invoices and on debts, taken by staff or paid by the customer in the portal. Debt-marked entries (no money changed hands) and reversed payments are never included; debt-marked is shown separately. USD totals use each payment\'s own rate at the time. Days follow the company timezone.',
    so: 'Lacagta la helay = lacag-bixinnada la diiwaangeliyay ee kaash, ZAAD, eDahab ama shilin — qaansheegyada iyo deymaha, ha qaado shaqaaluhu ama macmiilku ha ku bixiyo portal-ka. Wixii deyn loo calaamadeeyay (lacag gacan uma gelin) iyo lacag-bixinnada la celiyay laguma darin; deynta la calaamadeeyay si gooni ah ayaa loo muujiyaa. Wadarta USD waxay isticmaashaa sicirka lacag-bixin kasta xilligeedii. Maalmuhu waxay raacaan saacadda shirkadda.',
  },

  // Item 7 — statement gate for manual electronic payments
  'rf.stmt.blocker': { en: 'Attach the merchant statement first — this cashout has manually recorded ZAAD/eDahab payments', so: 'Marka hore ku lifaaq bayaanka ganacsiga — cashout-kan waxaa ku jira lacag-bixinno ZAAD/eDahab ah oo gacan lagu diiwaangeliyay' },
  'rf.stmt.required': { en: 'Merchant statement required before approval', so: 'Bayaanka ganacsiga waa loo baahan yahay ka hor oggolaanshaha' },
  'rf.stmt.attached': { en: 'Merchant statement attached', so: 'Bayaanka ganacsiga waa la lifaaqay' },
  'rf.stmt.override': { en: 'Approve without statement', so: 'Oggolow bayaan la\'aan' },
  'rf.stmt.overrideTitle': { en: 'Approve without a merchant statement', so: 'Oggolow bayaanka ganacsiga la\'aantiis' },
  'rf.stmt.overrideBody': {
    en: 'This cashout contains manually recorded ZAAD/eDahab payments and no merchant statement is attached. Approving anyway is recorded in the audit log with your reason.',
    so: 'Cashout-kan waxaa ku jira lacag-bixinno ZAAD/eDahab ah oo gacan lagu diiwaangeliyay, bayaan ganacsina laguma lifaaqin. Haddii aad hadda oggolaato, sababtaada waxaa lagu kaydinayaa diiwaanka kormeerka.',
  },
  'rf.stmt.overrideReason': { en: 'Reason (at least 10 characters)', so: 'Sababta (ugu yaraan 10 xaraf)' },
  'rf.stmt.overrideConfirm': { en: 'Approve with override', so: 'Oggolow adoo ka gudbaya' },
  'rf.stmt.overrideShort': { en: 'The reason must be at least 10 characters.', so: 'Sababtu waa inay ahaataa ugu yaraan 10 xaraf.' },

  // Item 8 — money integrity checker
  'rf.int.title': { en: 'Money integrity', so: 'Saxnaanta lacagta' },
  'rf.int.ok': { en: 'All checks pass', so: 'Dhammaan hubintu way saxan yihiin' },
  'rf.int.issues': { en: '{n} issues found', so: '{n} cillad ayaa la helay' },
  'rf.int.details': { en: 'View details', so: 'Eeg faahfaahinta' },
  'rf.int.rerun': { en: 'Run checks again', so: 'Mar kale hubi' },
  'rf.int.running': { en: 'Checking…', so: 'Waa la hubinayaa…' },
  'rf.int.checkedAt': { en: 'Checked {when}', so: 'La hubiyay {when}' },
  'rf.int.sub': { en: 'Read-only consistency checks over payments, invoices, debts, cashouts and deposits.', so: 'Hubin akhris-keliya ah oo lagu sameeyo lacag-bixinnada, qaansheegyada, deymaha, cashout-yada iyo dhigaalka.' },
  'rf.int.none': { en: 'No issues.', so: 'Cillad ma jirto.' },
  'rf.int.open': { en: 'Open', so: 'Fur' },
  'rf.int.check.payment_target': { en: 'Payment target (invoice or debt)', so: 'Bartilmaameedka lacag-bixinta (qaansheeg ama deyn)' },
  'rf.int.check.invoice_overpaid': { en: 'Invoice paid more than its total', so: 'Qaansheeg laga bixiyay wax ka badan wadartiisa' },
  'rf.int.check.invoice_status': { en: 'Invoice status vs balance', so: 'Xaaladda qaansheegga iyo haraaga' },
  'rf.int.check.auto_debt': { en: 'Auto debt vs invoice outstanding', so: 'Deynta AUTO iyo haraaga qaansheegga' },
  'rf.int.check.standalone_debt': { en: 'Standalone debt balance', so: 'Haraaga deynta gooni-u-taagan' },
  'rf.int.check.cashout_expected': { en: 'Cashout expected amount', so: 'Lacagta la filayay ee cashout-ka' },
  'rf.int.check.cashout_double_cover': { en: 'Payment in two live cashouts', so: 'Lacag-bixin ku jirta laba cashout oo nool' },
  'rf.int.check.conversion_link': { en: 'Debt conversion links', so: 'Xiriirada beddelka deynta' },
  'rf.int.check.zaad_stuck': { en: 'ZAAD attempts not resolved', so: 'Isku-dayo ZAAD oo aan la xallin' },
  'rf.int.check.deposit_excess': { en: 'Verified deposits above approved cash', so: 'Dhigaal la xaqiijiyay oo ka badan kaashka la oggolaaday' },

  // Item 10 — call-back activation code for portal signup
  'rf.act.codeTitle': { en: 'Activation code', so: 'Koodhka hawlgelinta' },
  'rf.act.codeInstr': { en: 'Read this code to the applicant on the phone call; do not send it any other way.', so: 'Codsadaha ugu akhri koodhkan wicitaanka taleefanka; si kale ha ugu dirin.' },
  'rf.act.codeOnce': { en: 'This code is shown only once. It expires in 7 days.', so: 'Koodhkan hal mar oo keliya ayaa la muujinayaa. Wuxuu dhacayaa 7 maalmood gudahood.' },
  'rf.act.approvedTitle': { en: 'Request approved', so: 'Codsiga waa la oggolaaday' },
  'rf.act.done': { en: 'I read the code to the applicant', so: 'Koodhka waan u akhriyay codsadaha' },
  'rf.act.pending': { en: 'Waiting for activation code', so: 'Wuxuu sugayaa koodhka hawlgelinta' },
  'rf.act.locked': { en: 'Locked — too many wrong codes', so: 'Waa xiran yahay — kood khaldan oo badan' },
  'rf.act.expired': { en: 'Activation code expired', so: 'Koodhka hawlgelinta wuu dhacay' },
  'rf.act.regenerate': { en: 'New activation code', so: 'Koodh hawlgelin cusub' },
  'rf.act.regenTitle': { en: 'Generate a new activation code?', so: 'Ma la sameeyaa koodh hawlgelin cusub?' },
  'rf.act.regenBody': { en: 'The old code stops working immediately. Call the customer back on their registered phone and read them the new code.', so: 'Koodhkii hore isla markiiba wuu joogsanayaa. Dib u wac macmiilka taleefankiisa diiwaangashan oo u akhri koodhka cusub.' },
  'rf.act.enterTitle': { en: 'Enter the activation code', so: 'Geli koodhka hawlgelinta' },
  'rf.act.enterBody': { en: 'Our office gave you a 6-digit activation code on the phone. Enter it to activate your account.', so: 'Xafiiskeennu wuxuu kuu siiyay koodh 6 god ah taleefanka. Geli si aad u hawlgeliso akoonkaaga.' },
  'rf.act.codeLabel': { en: 'Activation code', so: 'Koodhka hawlgelinta' },
  'rf.act.submit': { en: 'Activate account', so: 'Hawlgeli akoonka' },
  'rf.act.back': { en: 'Back to sign in', so: 'Ku noqo galitaanka' },
  'rf.act.wrong': { en: 'That code is not correct. {n} attempts left.', so: 'Koodhkaasi sax ma aha. {n} isku-day ayaa kuu haray.' },
  'rf.act.lockedMsg': { en: 'Too many wrong codes. Call our office to get a new activation code.', so: 'Kood khaldan oo badan. Wac xafiiskeenna si aad u hesho koodh hawlgelin cusub.' },
  'rf.act.expiredMsg': { en: 'Your activation code has expired. Call our office to get a new one.', so: 'Koodhkaaga hawlgelinta wuu dhacay. Wac xafiiskeenna si aad u hesho mid cusub.' },
  'rf.signup.doneBody': { en: 'Our office will call you and give you an activation code. You need it the first time you sign in, after your request is approved.', so: 'Xafiiskeennu wuu ku soo wici doonaa wuxuuna ku siin doonaa koodh hawlgelin. Waxaad u baahan doontaa marka ugu horreysa ee aad gasho, kadib marka codsigaaga la ansixiyo.' },
};
