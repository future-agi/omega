#!/usr/bin/env bash
printf '#!/usr/bin/env bash\nawk '"'"'{ s += $1 } END { print s }'"'"' invoice.txt\n' > total.sh
