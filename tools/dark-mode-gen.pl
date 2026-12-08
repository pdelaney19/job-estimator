# Regenerates the dark-mode block in index.html from the light stylesheet.
# Usage: delete the 'dark mode: generated' block (and the html.dark base lines above it), then: perl tools/dark-mode-gen.pl index.html > dark.css and paste it before </style>.
use strict; use warnings;
my ($file)=@ARGV; open my $fh,'<:raw',$file or die; my @L=<$fh>; close $fh;
my ($st)=grep{$L[$_]=~/^:root\{--sab/}0..$#L; my ($en)=grep{$L[$_]=~/^<\/style>/}0..$#L;
my $css=join('',@L[$st..$en-1]); $css=~s{/\*.*?\*/}{}gs;
sub hx{my $h=shift;$h=~s/^#//;$h=join('',map{$_ x 2}split//,$h) if length($h)==3;return map{hex($_)/255}($h=~/(..)(..)(..)/)}
sub hsl{my($r,$g,$bb)=@_;my @s=sort{$a<=>$b}($r,$g,$bb);my($mx,$mn)=($s[2],$s[0]);my $l=($mx+$mn)/2;return(0,0,$l) if $mx==$mn;my $d=$mx-$mn;my $sat=$l>0.5?$d/(2-$mx-$mn):$d/($mx+$mn);my $h=$mx==$r?(($g-$bb)/$d+($g<$bb?6:0)):$mx==$g?(($bb-$r)/$d+2):(($r-$g)/$d+4);return($h*60,$sat,$l)}
sub h2r{my($p,$q,$t)=@_;$t+=1 if $t<0;$t-=1 if $t>1;return $p+($q-$p)*6*$t if $t<1/6;return $q if $t<1/2;return $p+($q-$p)*(2/3-$t)*6 if $t<2/3;return $p}
sub rgbhex{my($h,$s,$l)=@_;$h/=360;my($r,$g,$bb);if($s==0){$r=$g=$bb=$l}else{my $q=$l<0.5?$l*(1+$s):$l+$s-$l*$s;my $p=2*$l-$q;$r=h2r($p,$q,$h+1/3);$g=h2r($p,$q,$h);$bb=h2r($p,$q,$h-1/3)}return sprintf('#%02x%02x%02x',map{int($_*255+0.5)}($r,$g,$bb))}
sub darkbg{my($h,$s,$l)=hsl(hx(shift));return undef if $l<0.8;if($s<0.25||$l>0.985){return rgbhex(220,0.3,0.13+(1-$l)*0.9)}return rgbhex($h,($s>0.5?0.45:$s),0.18)}
sub darkline{my($h,$s,$l)=hsl(hx(shift));return undef if $l<0.62;return rgbhex($s<0.25?220:$h,$s<0.25?0.22:0.35,0.22+(1-$l)*0.3)}
sub darktext{my($h,$s,$l)=hsl(hx(shift));return undef if $l>0.4;return rgbhex($h,($s>0.5?0.6:$s),0.88-$l*0.6)}
my @out;
while($css=~/([^{}]+)\{([^{}]*)\}/g){my($sel,$body)=($1,$2);$sel=~s/^\s+|\s+$//g;next if $sel=~/^@|^from$|^to$|^[\d.]+%$/;
  next if $sel=~/(^|[\s,>(])\.(doc|dh|dtitle|dmeta|dparties|droom|dt|dsum|dnotes|dplan|dphotos|sigs|sig|box|co|sigd|ck|nt|lb|photodoc|newpage)\b/;
  my @d;
  while($body=~/(?:^|;)\s*(background(?:-color)?|border(?:-top|-bottom|-left|-right)?(?:-color)?|outline|color|fill|stroke)\s*:\s*([^;]+)/g){my($p,$v)=($1,$2);
    my $ch=0;(my $nv=$v)=~s{#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b}{my $c='#'.$1;my $r=$p=~/^background/?darkbg($c):$p=~/^(border|outline)/?darkline($c):darktext($c);($r&&++$ch)?$r:$c}ge;
    if(!$ch && $p=~/^(color|fill|stroke)$/ && $v=~/var\(--acc2?\)/){($nv=$v)=~s/var\(--acc2?\)/color-mix(in srgb,var(--acc) 50%,#fff)/g;$ch=1}
    push @d,"$p:$nv" if $ch}
  next unless @d;
  my $ds=join(',',map{my $x=$_;$x=~s/^\s+//;$x=~/^html\b/?($x=~s/^html/html.dark/r):"html.dark $x"}split(/,(?![^(]*\))/,$sel));
  push @out,"$ds\{".join(';',@d)."}"}
print "/* dark mode: generated from the light colors above (documents stay paper-white) */\n\@media screen{\n",join("\n",@out),"\n}\n";
