# frozen_string_literal: true

# Writes test/fixtures/deinflection-parity.json.gz: every candidate daidai's
# deinflector gives for the surfaces of its outside references (Yomitan's,
# 10ten's and J-UniMorph's cases) and for the rule gates' own cases, with the
# irregular classes each one matches, for deinflection.test.ts to hold
# Reader's port to. Run it with the daidai checkout whose rules Reader vendors:
#
#   ruby script/deinflection-parity.rb ../daidai
$LOAD_PATH.unshift(File.join(File.expand_path(ARGV.fetch(0)), "lib"))
require "daidai"
require "json"
require "zlib"

references = File.join(File.expand_path(ARGV.fetch(0)), "test/references")
column = ->(file, index) { File.readlines(File.join(references, file), chomp: true).reject { _1.start_with?("#") }.map { _1.split("\t")[index] } }
gates = %w[お読みになる お読みになりました お待ちいたしました ご説明します ご確認ください お洗いにならないでください おきる お茶 お読む
           頼りになる 読みになります おかえし こうてき かいてき してき かんそう 元気そう 静かそう 便利そう ありそう 楽そう
           行くな 食べな 行きな みな おかしな よびな きれいな 食べないで 来ないで ゆいちゃう ゆっちゃう
           行ったって 高くたって 持ってった 飛んでって 持ってく 行ってきます 食べていた]
surfaces = (column.("yomitan.tsv", 2) + column.("tenten.tsv", 1) + column.("junimorph.tsv", 1) + gates).compact.uniq.sort

# The classes whose paradigm matches_pos? holds a candidate to, and vs-c.
codes = [ *Daidai::Deinflector::IRREGULAR_POS.keys, "vs-c" ]
cases = surfaces.to_h do |surface|
  [ surface, Daidai.deinflect(surface).map do |found|
    [ found.term, found.inflections, found.word_classes, found.base_surface, codes.select { found.matches_pos?([ _1 ]) } ]
  end ]
end
Zlib::GzipWriter.open(File.expand_path("../test/fixtures/deinflection-parity.json.gz", __dir__)) do |gzip|
  gzip.mtime = 0
  gzip.write("{\n#{cases.map { |surface, found| "  #{surface.to_json}: #{found.to_json}" }.join(",\n")}\n}\n")
end
