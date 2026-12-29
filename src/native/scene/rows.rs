//! Incremental layout for the fixed-height account track list. The total
//! height (including its two spacers) is invariant while the window moves.
//! A different layout, unexpected height or invalid UID triggers normal reflow.
use super::*;
use std::collections::HashSet;

#[derive(Deserialize)]
pub(super) struct Window {
    id: u32,
    offset: f32,
    step: f32,
    order: Vec<u32>,
    add: Vec<Node>,
}

fn invalid() -> io::Error {
    io::Error::other("Track window requires layout")
}

impl Scene {
    pub(super) fn shift_rows(&mut self, patch: Window, text: &mut Text) -> io::Result<()> {
        let Window {
            id,
            offset,
            step,
            order,
            add,
        } = patch;
        let list = *self.ids.get(&id).ok_or_else(invalid)?;
        let parent = &self.items[list];
        if parent.node.id != "tracks"
            || parent.node.has("grid")
            || !(36.0..=200.0).contains(&step)
            || !offset.is_finite()
            || offset < 0.
            || order.is_empty()
            || order.len() > 256
            || add.len() > order.len()
        {
            return Err(invalid());
        }
        let old_children = parent.children.clone();
        let wanted = order.iter().copied().collect::<HashSet<_>>();
        let template = old_children
            .iter()
            .map(|&i| &self.items[i])
            .find(|r| r.node.has("track"))
            .ok_or_else(invalid)?;
        let x = template.layout.location.x;
        let y = parent.layout.border.top + parent.layout.padding.top + offset;
        let width = template.layout.size.width;
        let env = css::child_env(parent.env, &parent.node, 0);
        if wanted.len() != order.len()
            || (template.layout.size.height - step).abs() > 0.5
            || y + step * order.len() as f32 > parent.layout.size.height + 1.
        {
            return Err(invalid());
        }

        // Calculate only new row subtrees, in exactly the same inherited
        // CSS, font and width context as their siblings.
        text.begin();
        let empty = Scene::default();
        let initial_count = self.items.len();
        for row in add {
            if !row.has("track") || !wanted.contains(&row.u) || self.ids.contains_key(&row.u) {
                return Err(invalid());
            }
            let mut tree = TaffyTree::<usize>::new();
            tree.disable_rounding();
            let mut nodes = Vec::new();
            let first = self.add(&mut tree, &mut nodes, row, env, Some(list), &empty)?;
            let root = nodes[0];
            let mut style = tree.style(root).map_err(io::Error::other)?.clone();
            style.size.width = length(width);
            tree.set_style(root, style).map_err(io::Error::other)?;
            tree.compute_layout_with_measure(
                root,
                Size {
                    width: AvailableSpace::Definite(width),
                    height: AvailableSpace::MaxContent,
                },
                |known, available, _, index, _| {
                    index.map_or(Size::ZERO, |i| {
                        measure(text, &self.items, *i, known, available)
                    })
                },
            )
            .map_err(io::Error::other)?;
            for (k, key) in nodes.into_iter().enumerate() {
                let item = &mut self.items[first + k];
                item.layout = *tree.layout(key).map_err(io::Error::other)?;
                let l = item.layout;
                item.extent = [
                    (l.content_size.width + l.border.right + l.padding.right).max(l.size.width),
                    (l.content_size.height + l.border.bottom + l.padding.bottom).max(l.size.height),
                ];
            }
            if (self.items[first].layout.size.height - step).abs() > 0.5 {
                return Err(invalid());
            }
        }
        self.appended = self.items.len() - initial_count;
        let mut children = Vec::with_capacity(order.len());
        for (index, uid) in order.into_iter().enumerate() {
            let i = *self.ids.get(&uid).ok_or_else(invalid)?;
            let item = &mut self.items[i];
            if item.parent != Some(list) || !item.node.has("track") {
                return Err(invalid());
            }
            item.layout.location.x = x;
            item.layout.location.y = y + index as f32 * step;
            children.push(i);
        }
        self.items[list].children = children;

        // DOM spacers have no hit target. Retire them and evicted row trees
        // together. Keep the arena bounded, including after a long scroll.
        let mut retire: Vec<_> = old_children
            .into_iter()
            .filter(|&i| !wanted.contains(&self.items[i].node.u))
            .collect();
        if !retire.is_empty() {
            let mut map = vec![0; self.items.len()];
            while let Some(i) = retire.pop() {
                map[i] = usize::MAX;
                retire.extend(self.items[i].children.iter().copied());
            }
            let mut index = 0;
            let mut kept = 0;
            self.items.retain(|_| {
                let slot = &mut map[index];
                index += 1;
                if *slot == usize::MAX {
                    return false;
                }
                *slot = kept;
                kept += 1;
                true
            });
            for item in &mut self.items {
                if let Some(i) = &mut item.parent {
                    *i = map[*i];
                }
                for child in &mut item.children {
                    *child = map[*child];
                }
            }
            for root in &mut self.roots {
                *root = map[*root];
            }
            self.ids.retain(|_, i| {
                *i = map[*i];
                *i != usize::MAX
            });
        }
        self.position(text);
        Ok(())
    }
}
