import { Button, Input, Label, ListBox, Select, Switch, Table, Tabs, TextField } from '@heroui/react';
import { ConfirmDialog, Panel, PageHeader, StatTile, StatusChip } from '../components/ui';

/** 仅开发期使用的组件样板页：确认 HeroUI v3 的组合式 API 在真实浏览器里可用。 */
export default function GalleryPage() {
  return (
    <div className="mx-auto max-w-5xl p-8">
      <PageHeader
        title="组件样板"
        description="HeroUI v3 组合式 API 的最小可用样例，用来验证表格、下拉、弹层与表单。"
        actions={<Button variant="primary">主按钮</Button>}
      />
      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <StatTile label="设备" value="12" hint="3 台在线" tone="accent" />
        <StatTile label="会话" value="4" hint="最近 24 小时" tone="success" />
        <StatTile label="告警" value="0" hint="无需处理" />
      </div>
      <Panel title="表格" description="react-aria 表格" className="mb-6">
        <Table>
          <Table.Content aria-label="设备列表">
            <Table.Header>
              <Table.Column isRowHeader>名称</Table.Column>
              <Table.Column>状态</Table.Column>
              <Table.Column>地址</Table.Column>
            </Table.Header>
            <Table.Body>
              <Table.Row>
                <Table.Cell>工作站</Table.Cell>
                <Table.Cell>
                  <StatusChip tone="success">在线</StatusChip>
                </Table.Cell>
                <Table.Cell className="orm-mono">192.0.2.10:9700</Table.Cell>
              </Table.Row>
              <Table.Row>
                <Table.Cell>笔记本</Table.Cell>
                <Table.Cell>
                  <StatusChip tone="default">离线</StatusChip>
                </Table.Cell>
                <Table.Cell className="orm-mono">192.0.2.11:9700</Table.Cell>
              </Table.Row>
            </Table.Body>
          </Table.Content>
        </Table>
      </Panel>
      <div className="grid gap-6 md:grid-cols-2">
        <Panel title="表单">
          <div className="flex flex-col gap-4">
            <TextField className="flex flex-col gap-1.5">
              <Label className="text-xs text-white/55">邮箱</Label>
              <Input placeholder="me@example.com" />
            </TextField>
            <Select placeholder="选择模式">
              <Label className="text-xs text-white/55">模式</Label>
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  <ListBox.Item id="pair">配对码</ListBox.Item>
                  <ListBox.Item id="account">账号</ListBox.Item>
                </ListBox>
              </Select.Popover>
            </Select>
            <Switch>
              <Switch.Content>启用 TLS</Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
            </Switch>
          </div>
        </Panel>
        <Panel title="弹层">
          <div className="flex flex-wrap gap-2">
            <ConfirmDialog
              title="删除设备？"
              description="删除后该设备需要重新配对。"
              confirmText="删除"
              danger
              onConfirm={() => undefined}
            >
              {(open) => (
                <Button variant="danger-soft" onPress={open}>
                  删除设备
                </Button>
              )}
            </ConfirmDialog>
          </div>
          <div className="mt-4">
            <Tabs>
              <Tabs.List>
                <Tabs.Tab id="a">概览</Tabs.Tab>
                <Tabs.Tab id="b">明细</Tabs.Tab>
              </Tabs.List>
              <Tabs.Panel id="a">概览内容</Tabs.Panel>
              <Tabs.Panel id="b">明细内容</Tabs.Panel>
            </Tabs>
          </div>
        </Panel>
      </div>
    </div>
  );
}
